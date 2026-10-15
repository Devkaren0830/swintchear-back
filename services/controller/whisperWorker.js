/**
 * Worker de transcripción local (Whisper).
 *
 * Por qué existe: en Node, @xenova/transformers usa onnxruntime-node con el
 * execution provider `cpu`, es decir inferencia nativa SÍNCRONA. Si corre en
 * index.js, el event loop se congela durante toda la transcripción y el
 * servidor HTTP, Socket.io y Baileys dejan de responder (ninguna petición
 * nueva se procesa). Corriendo aquí, el hilo principal queda libre.
 *
 * El modelo se carga una sola vez y se reutiliza en todos los trabajos.
 *
 * Protocolo:
 *   main -> worker : { id, filePath, model, maxSeconds }
 *   worker -> main : { id, ok: true,  result: { text, words, duration } }
 *   worker -> main : { id, ok: false, error: string }
 */
import fs from "fs";
import { parentPort } from "worker_threads";
import { pipeline, env } from "@xenova/transformers";
import pkgWavefile from "wavefile";

const { WaveFile } = pkgWavefile;

// Permite cargar el modelo local de Whisper en Node.js
env.allowRemoteModels = true;

const FALLBACK_MODEL = "Xenova/whisper-tiny";

let modelPromise = null;
let loadedModel = null;

function getTranscriber(model) {
  if (modelPromise && loadedModel === model) return modelPromise;
  loadedModel = model;
  console.log(`🤖 [Whisper Worker] Cargando modelo local ${model}...`);
  modelPromise = pipeline("automatic-speech-recognition", model)
    .then((transcriber) => {
      console.log("✅ [Whisper Worker] Modelo local listo y cargado en memoria");
      return transcriber;
    })
    .catch((err) => {
      // Permitir reintentar la carga si falló.
      modelPromise = null;
      loadedModel = null;
      throw err;
    });
  return modelPromise;
}

async function loadTranscriber(model) {
  try {
    return await getTranscriber(model);
  } catch (err) {
    if (model === FALLBACK_MODEL) throw err;
    console.error(
      `❌ [Whisper Worker] Error al cargar ${model}, probando con ${FALLBACK_MODEL}:`,
      err.message,
    );
    return getTranscriber(FALLBACK_MODEL);
  }
}

async function transcribeJob(job) {
  const { filePath, model, maxSeconds } = job;

  const fileBuffer = fs.readFileSync(filePath);
  const wav = new WaveFile(fileBuffer);

  // Verificación explícita del formato real del audio antes de transcribir.
  const sampleRate = wav.fmt.sampleRate;
  const numChannels = wav.fmt.numChannels;
  const bytesPerSample = wav.fmt.bitsPerSample / 8;
  const audioDuration =
    wav.data.samples.length / (sampleRate * numChannels * bytesPerSample);

  console.log(
    `🔎 [Whisper Worker] Audio recibido -> sampleRate: ${sampleRate}Hz, canales: ${numChannels}, duración: ${audioDuration.toFixed(1)}s`,
  );

  if (!Number.isFinite(audioDuration) || audioDuration > maxSeconds) {
    throw new Error(
      `El audio supera el máximo de ${maxSeconds / 60} minutos para transcripción local`,
    );
  }
  if (sampleRate !== 16000 || numChannels !== 1) {
    console.warn(
      "⚠️ [Whisper Worker] El audio NO está en 16kHz mono. La calidad de la transcripción puede verse afectada.",
    );
  }

  // Asegurar muestras float32
  wav.toBitDepth("32f");
  let samples = wav.getSamples();
  if (Array.isArray(samples)) {
    samples = samples[0];
  }

  console.log("🎙️ [Whisper Worker] Procesando muestras de audio reales...");
  const transcriber = await loadTranscriber(model);

  const result = await transcriber(samples, {
    language: "spanish",
    task: "transcribe",
    return_timestamps: "word",
    // Whisper solo "ve" ventanas de 30s de forma nativa. Sin chunking,
    // cualquier audio más largo que eso se corta o se transcribe mal.
    chunk_length_s: 30,
    stride_length_s: 5,
    // Reduce el riesgo de que el modelo repita o alucine frases en silencios largos
    condition_on_previous_text: false,
  });

  const text = result.text ? result.text.trim() : "";
  const words = (result.chunks || []).map((chunk) => ({
    word: chunk.text,
    start: chunk.timestamp ? chunk.timestamp[0] : 0,
    end: chunk.timestamp ? chunk.timestamp[1] : 0,
  }));

  return {
    text: text || "No se pudo detectar audio legible en la grabación.",
    words,
    duration: words.length > 0 ? words[words.length - 1].end : 0,
  };
}

// Los trabajos se atienden en serie: la cola ya los serializa en el hilo
// principal, pero así nunca se pisan dos inferencias aunque algo falle.
let chain = Promise.resolve();

parentPort.on("message", (job) => {
  chain = chain
    .then(async () => {
      try {
        const result = await transcribeJob(job);
        parentPort.postMessage({ id: job.id, ok: true, result });
      } catch (err) {
        console.error("❌ [Whisper Worker] Error al transcribir:", err.message);
        parentPort.postMessage({
          id: job.id,
          ok: false,
          error: err.message || "Error desconocido al transcribir",
        });
      }
    })
    .catch(() => {});
});
