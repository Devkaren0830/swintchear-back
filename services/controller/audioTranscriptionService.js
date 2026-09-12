import fs from "fs";
import path from "path";
import os from "os";
import { exec } from "child_process";
import util from "util";
import ffmpegPath from "ffmpeg-static";
import pkgWavefile from "wavefile";
import { pipeline, env } from "@xenova/transformers";

const { WaveFile } = pkgWavefile;
const MAX_LOCAL_AUDIO_SECONDS = 10 * 60;

// Permite cargar el modelo local de Whisper en Node.js
env.allowRemoteModels = true;

const execPromise = util.promisify(exec);

export function isAllowedAudioUrl(audioSource) {
  try {
    const audioUrl = new URL(audioSource);
    return (
      audioUrl.protocol === "https:" &&
      (audioUrl.hostname === "cloudinary.com" ||
        audioUrl.hostname.endsWith(".cloudinary.com"))
    );
  } catch {
    return false;
  }
}

export class AudioTranscriptionService {
  constructor() {
    this.transcriberPipeline = null;
    this.isPipelineLoading = false;
    this.transcriptionModel =
      process.env.TRANSCRIPTION_MODEL || "Xenova/whisper-tiny";
  }

  /**
   * Inicializar el pipeline local de Whisper en Node.js (@xenova/transformers)
   * Usa whisper-tiny por defecto para evitar que el proceso consuma toda la
   * memoria disponible en equipos donde también se ejecuta VS Code.
   */
  async getTranscriber() {
    if (this.transcriberPipeline) return this.transcriberPipeline;

    if (this.isPipelineLoading) {
      while (this.isPipelineLoading) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return this.transcriberPipeline;
    }

    try {
      this.isPipelineLoading = true;
      console.log(
        `🤖 [Whisper Node] Cargando modelo local ${this.transcriptionModel}...`,
      );

      this.transcriberPipeline = await pipeline(
        "automatic-speech-recognition",
        this.transcriptionModel,
      );
      console.log("✅ [Whisper Node] Modelo local listo y cargado en memoria");
      return this.transcriberPipeline;
    } catch (err) {
      console.error(
        `❌ [Whisper Node] Error al cargar ${this.transcriptionModel}, probando con whisper-tiny:`,
        err.message,
      );
      try {
        this.transcriberPipeline = await pipeline(
          "automatic-speech-recognition",
          "Xenova/whisper-tiny",
        );
        return this.transcriberPipeline;
      } catch (e) {
        console.error("❌ Error fatal al cargar pipeline local:", e);
        return null;
      }
    } finally {
      this.isPipelineLoading = false;
    }
  }

  /**
   * Preprocesamiento del Audio:
   * Convierte cualquier formato proveniente de Cloudinary (mp3, ogg, webm, m4a, wav)
   * a formato WAV mono a 16kHz PCM de 16 bits, forzando el codec para evitar
   * que ffmpeg elija un formato que wavefile no pueda leer correctamente.
   */
  async preprocessAudio(inputFilePath) {
    const tempDir = os.tmpdir();
    const outputFilePath = path.join(tempDir, `processed_${Date.now()}.wav`);

    try {
      const ffmpegBin = ffmpegPath || "ffmpeg";
      // Forzamos PCM 16-bit little endian, mono, 16kHz -> el formato que espera Whisper
      const command = `"${ffmpegBin}" -y -i "${inputFilePath}" -ac 1 -ar 16000 -acodec pcm_s16le "${outputFilePath}"`;
      const { stderr } = await execPromise(command);

      if (
        !fs.existsSync(outputFilePath) ||
        fs.statSync(outputFilePath).size === 0
      ) {
        throw new Error("ffmpeg no generó un archivo de salida válido");
      }

      console.log(
        "✅ [AudioPreprocessor] Audio normalizado a 16kHz mono PCM (ffmpeg-static)",
      );
      return outputFilePath;
    } catch (err) {
      // OJO: si esto se dispara, se está usando el archivo ORIGINAL sin convertir,
      // lo que casi siempre produce una transcripción mala o vacía.
      console.error(
        "⚠️ [AudioPreprocessor] Falló la conversión con ffmpeg, se usará el archivo original SIN procesar:",
        err.message,
      );
      return inputFilePath;
    }
  }

  /**
   * Transcribir usando el modelo Whisper local en Node (@xenova/transformers)
   */
  async transcribeWithNodeLibrary(filePath) {
    try {
      const transcriber = await this.getTranscriber();
      if (!transcriber) {
        throw new Error(
          "El modelo de transcripción no se pudo cargar en Node.js",
        );
      }

      const fileBuffer = fs.readFileSync(filePath);
      const wav = new WaveFile(fileBuffer);

      // Verificación explícita del formato real del audio antes de transcribir.
      // Si sampleRate no es 16000 o numChannels no es 1, el paso de ffmpeg falló
      // silenciosamente y este es el origen más probable de una mala transcripción.
      const sampleRate = wav.fmt.sampleRate;
      const numChannels = wav.fmt.numChannels;
      const bytesPerSample = wav.fmt.bitsPerSample / 8;
      const audioDuration =
        wav.data.samples.length /
        (sampleRate * numChannels * bytesPerSample);
      console.log(
        `🔎 [Whisper Node] Audio recibido -> sampleRate: ${sampleRate}Hz, canales: ${numChannels}, duración: ${audioDuration.toFixed(1)}s`,
      );
      if (
        !Number.isFinite(audioDuration) ||
        audioDuration > MAX_LOCAL_AUDIO_SECONDS
      ) {
        throw new Error(
          `El audio supera el máximo de ${MAX_LOCAL_AUDIO_SECONDS / 60} minutos para transcripción local`,
        );
      }
      if (sampleRate !== 16000 || numChannels !== 1) {
        console.warn(
          "⚠️ [Whisper Node] El audio NO está en 16kHz mono. La calidad de la transcripción puede verse afectada.",
        );
      }

      // Asegurar muestras float32
      wav.toBitDepth("32f");
      let samples = wav.getSamples();
      if (Array.isArray(samples)) {
        samples = samples[0];
      }

      console.log("🎙️ [Whisper Node] Procesando muestras de audio reales...");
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
      const chunks = result.chunks || [];
      const words = chunks.map((chunk) => ({
        word: chunk.text,
        start: chunk.timestamp ? chunk.timestamp[0] : 0,
        end: chunk.timestamp ? chunk.timestamp[1] : 0,
      }));

      return {
        text: text || "No se pudo detectar audio legible en la grabación.",
        words: words,
        duration: words.length > 0 ? words[words.length - 1].end : 0,
      };
    } catch (err) {
      console.error("❌ [Whisper Node] Error al transcribir:", err.message);
      return {
        text: "No se pudo procesar la transcripción del audio.",
        words: [],
        duration: 0,
      };
    }
  }

  /**
   * Transcripción usando la API de OpenAI (whisper-1 / gpt-4o-transcribe).
   * Normalmente da mejor precisión que el modelo local, especialmente con
   * audio comprimido o con ruido, como el que suele venir de Cloudinary.
   * Requiere OPENAI_API_KEY. Devuelve null si no está disponible o falla,
   * para poder hacer fallback al modelo local sin romper el flujo.
   */
  async transcribeWithOpenAI(filePath) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return null;

    try {
      const fileBuffer = fs.readFileSync(filePath);
      const form = new FormData();
      form.append("file", new Blob([fileBuffer]), path.basename(filePath));
      form.append("model", "whisper-1");
      form.append("language", "es");
      form.append("response_format", "verbose_json");
      form.append("timestamp_granularities[]", "word");

      const response = await fetch(
        "https://api.openai.com/v1/audio/transcriptions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        },
      );

      if (!response.ok) {
        const errText = await response.text();
        console.error(
          "❌ [OpenAI Whisper] Error de API:",
          response.status,
          errText,
        );
        return null;
      }

      const data = await response.json();
      const words = (data.words || []).map((w) => ({
        word: w.word,
        start: w.start,
        end: w.end,
      }));

      console.log("✅ [OpenAI Whisper] Transcripción obtenida vía API");
      return {
        text: data.text ? data.text.trim() : "",
        words,
        duration:
          data.duration || (words.length > 0 ? words[words.length - 1].end : 0),
      };
    } catch (err) {
      console.error(
        "❌ [OpenAI Whisper] Excepción al llamar a la API:",
        err.message,
      );
      return null;
    }
  }

  /**
   * Refinar texto (si se cuenta con API key o procesamiento básico)
   */
  async refineText(rawText) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey || !rawText) return rawText;

    const systemPrompt =
      "Eres un asistente experto en corrección de texto y gramática en español.";
    const userPrompt = `Corrige la puntuación, gramática y palabras mal interpretadas del siguiente texto manteniendo exactamente el significado original:\n\n"${rawText}"`;

    try {
      const response = await fetch(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            temperature: 0.2,
          }),
        },
      );

      if (!response.ok) return rawText;
      const data = await response.json();
      return (
        data.choices?.[0]?.message?.content?.trim().replace(/^"|"$/g, "") ||
        rawText
      );
    } catch (err) {
      return rawText;
    }
  }

  /**
   * Flujo principal de transcripción de audio (compatible con URLs HTTPS de Cloudinary, Base64 o blobs)
   */
  async transcribeAudio(audioSource) {
    const tempDir = os.tmpdir();
    const inputFilePath = path.join(tempDir, `input_${Date.now()}.bin`);
    const maxAudioBytes = 25 * 1024 * 1024;

    try {
      // 1. Descargar o decodificar el archivo de audio
      if (
        audioSource.startsWith("http://") ||
        audioSource.startsWith("https://")
      ) {
        if (!isAllowedAudioUrl(audioSource)) {
          throw new Error("La URL del audio no pertenece a un proveedor permitido");
        }
        console.log(
          `📥 [AudioDownloader] Descargando audio desde Cloudinary/HTTPS: ${audioSource}`,
        );
        const res = await fetch(audioSource, {
          redirect: "error",
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          throw new Error(
            `No se pudo descargar el audio desde Cloudinary (HTTP ${res.status})`,
          );
        }
        const contentLength = Number(res.headers.get("content-length") || 0);
        if (contentLength > maxAudioBytes) {
          throw new Error("El audio supera el tamaño máximo permitido");
        }
        const arrayBuffer = await res.arrayBuffer();
        if (arrayBuffer.byteLength > maxAudioBytes) {
          throw new Error("El audio supera el tamaño máximo permitido");
        }
        fs.writeFileSync(inputFilePath, Buffer.from(arrayBuffer));
      } else if (
        audioSource.startsWith("data:") ||
        audioSource.startsWith("blob:")
      ) {
        const base64Data = audioSource.replace(/^data:audio\/\w+;base64,/, "");
        if (base64Data.length > Math.ceil(maxAudioBytes * 1.4)) {
          throw new Error("El audio supera el tamaño máximo permitido");
        }
        fs.writeFileSync(inputFilePath, Buffer.from(base64Data, "base64"));
      } else {
        if (audioSource.length > Math.ceil(maxAudioBytes * 1.4)) {
          throw new Error("El audio supera el tamaño máximo permitido");
        }
        fs.writeFileSync(inputFilePath, Buffer.from(audioSource, "base64"));
      }

      // 2. Preprocesamiento con ffmpeg (Soporta mp3, ogg, webm, m4a, wav provenientes de Cloudinary -> 16kHz mono PCM)
      const processedFilePath = await this.preprocessAudio(inputFilePath);

      // 3. Intentar transcripción con la API de OpenAI primero (más precisa).
      //    Si no hay API key configurada o falla, se hace fallback al modelo local.
      let finalResult = await this.transcribeWithOpenAI(processedFilePath);
      let usedOpenAI = !!finalResult;

      if (!finalResult) {
        console.log(
          "ℹ️ [Transcripción] Usando modelo local (Xenova/whisper) como fallback",
        );
        finalResult = await this.transcribeWithNodeLibrary(processedFilePath);
      }

      // 4. Refinamiento opcional del texto (solo tiene sentido aplicarlo si vino del modelo
      //    local; si ya usamos la API de OpenAI, el texto ya suele venir limpio, pero
      //    igual se puede pasar por refineText sin problema)
      const refinedText = await this.refineText(finalResult.text);

      // Limpieza de temporales
      try {
        if (fs.existsSync(inputFilePath)) fs.unlinkSync(inputFilePath);
        if (
          processedFilePath !== inputFilePath &&
          fs.existsSync(processedFilePath)
        ) {
          fs.unlinkSync(processedFilePath);
        }
      } catch (e) {}

      return {
        success: true,
        transcription: refinedText,
        rawText: finalResult.text,
        words: finalResult.words,
        duration: finalResult.duration,
        source: usedOpenAI ? "openai" : "local",
      };
    } catch (error) {
      console.error("[AudioTranscriptionService] Error:", error.message);
      try {
        if (fs.existsSync(inputFilePath)) fs.unlinkSync(inputFilePath);
      } catch (e) {}
      throw error;
    }
  }
}

export default new AudioTranscriptionService();
