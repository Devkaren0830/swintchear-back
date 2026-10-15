import fs from "fs";
import path from "path";
import os from "os";
import { exec } from "child_process";
import util from "util";
import { Worker } from "worker_threads";
import ffmpegPath from "ffmpeg-static";

const execPromise = util.promisify(exec);
const MAX_LOCAL_AUDIO_SECONDS = 10 * 60;

// Worker que corre la inferencia de Whisper fuera del hilo principal.
const WHISPER_WORKER_URL = new URL("./whisperWorker.js", import.meta.url);

// Cuántas transcripciones locales pueden esperar en cola antes de rechazar.
const MAX_QUEUE = 3;
// Si una inferencia no termina en este tiempo, se mata el worker y se
// arranca uno nuevo (si no, la cola se quedaría bloqueada para siempre).
const JOB_TIMEOUT_MS = 6 * 60 * 1000;
// Tras un 429 de OpenAI (sin créditos), cuánto tiempo se salta la API.
const OPENAI_RETRY_MS = Number(
  process.env.OPENAI_RETRY_MS || 15 * 60 * 1000,
);
const OPENAI_TIMEOUT_MS = 30_000;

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
    this.transcriptionModel =
      process.env.TRANSCRIPTION_MODEL || "Xenova/whisper-tiny";

    // ── Worker local (Whisper) ────────────────────────────────
    this.worker = null;
    this.jobs = new Map(); // id -> { resolve, reject, timer }
    this.queue = []; // trabajos locales pendientes
    this.running = null; // trabajo local en curso
    this.nextJobId = 1;

    // Dedupe: la misma fuente de audio en vuelo comparte la promesa.
    this.inFlightBySource = new Map();

    // ── Circuit breaker de OpenAI ─────────────────────────────
    this.openaiBlockedUntil = 0;
  }

  // ────────────────────────────────────────────────────────────
  //  Worker local de Whisper
  // ────────────────────────────────────────────────────────────
  ensureWorker() {
    if (this.worker) return this.worker;

    const worker = new Worker(WHISPER_WORKER_URL);
    worker.on("message", (msg) => this.onWorkerMessage(msg));
    worker.on("error", (err) => this.retireWorker(worker, err));
    worker.on("exit", (code) =>
      this.retireWorker(
        worker,
        code === 0 ? null : new Error(`El worker de Whisper terminó con código ${code}`),
      ),
    );
    this.worker = worker;
    console.log(
      `🧵 [Whisper Node] Worker de transcripción iniciado (threadId ${worker.threadId})`,
    );
    return worker;
  }

  onWorkerMessage(msg) {
    const job = this.jobs.get(msg.id);
    if (!job) return;

    clearTimeout(job.timer);
    this.jobs.delete(msg.id);
    this.running = null;

    if (msg.ok) job.resolve(msg.result);
    else job.reject(new Error(msg.error || "No se pudo transcribir el audio"));

    this.processQueue();
  }

  /**
   * Descarta un worker muerto o colgado: rechaza el trabajo en curso y deja
   * la lista lista para arrancar uno nuevo con la siguiente petición.
   */
  retireWorker(worker, error) {
    if (this.worker !== worker) return; // ya fue reemplazado
    this.worker = null;
    try {
      worker.terminate();
    } catch {
      /* el worker ya no existe */
    }

    const failure =
      error || new Error("El proceso de transcripción local se interrumpió");
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(failure);
    }
    this.jobs.clear();
    this.running = null;

    if (error) {
      console.error("❌ [Whisper Node] Worker inesperado:", error.message);
    }
    this.processQueue();
  }

  processQueue() {
    if (this.running || this.queue.length === 0) return;

    const item = this.queue.shift();
    this.running = item;
    const id = String(this.nextJobId++);

    const timer = setTimeout(() => {
      console.error(
        `⏱️ [Whisper Node] Trabajo ${id} superó ${JOB_TIMEOUT_MS / 60000} min, reiniciando worker.`,
      );
      this.retireWorker(
        this.worker,
        new Error("La transcripción local superó el tiempo máximo permitido"),
      );
    }, JOB_TIMEOUT_MS);

    this.jobs.set(id, {
      resolve: item.resolve,
      reject: item.reject,
      timer,
    });

    try {
      this.ensureWorker().postMessage({
        id,
        filePath: item.filePath,
        model: this.transcriptionModel,
        maxSeconds: MAX_LOCAL_AUDIO_SECONDS,
      });
    } catch (err) {
      clearTimeout(timer);
      this.jobs.delete(id);
      this.running = null;
      item.reject(err);
    }
  }

  /** Encola una transcripción local. Siempre en serie: una a la vez. */
  runLocalTranscription(filePath) {
    return new Promise((resolve, reject) => {
      if (this.queue.length >= MAX_QUEUE) {
        reject(
          new Error(
            "Ya hay varias transcripciones en cola. Intenta de nuevo en unos segundos.",
          ),
        );
        return;
      }
      this.queue.push({ filePath, resolve, reject });
      this.processQueue();
    });
  }

  // ────────────────────────────────────────────────────────────
  //  Preprocesamiento
  // ────────────────────────────────────────────────────────────

  /**
   * Preprocesamiento del Audio:
   * Convierte cualquier formato proveniente de Cloudinary (mp3, ogg, webm, m4a, wav)
   * a formato WAV mono a 16kHz PCM de 16 bits, forzando el codec para evitar
   * que ffmpeg elija un formato que wavefile no pueda leer correctamente.
   */
  async preprocessAudio(inputFilePath) {
    const tempDir = os.tmpdir();
    const outputFilePath = path.join(
      tempDir,
      `processed_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.wav`,
    );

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

  // ────────────────────────────────────────────────────────────
  //  OpenAI (API) con circuit breaker
  // ────────────────────────────────────────────────────────────

  /** Solo llama a OpenAI si hay key y no estamos en la ventana de bloqueo. */
  canUseOpenAI() {
    return (
      Boolean(process.env.OPENAI_API_KEY) &&
      Date.now() >= this.openaiBlockedUntil
    );
  }

  /** Salta OpenAI temporalmente (p. ej. sin créditos) y avisa una sola vez. */
  disableOpenAI(reason) {
    if (Date.now() < this.openaiBlockedUntil) return;
    this.openaiBlockedUntil = Date.now() + OPENAI_RETRY_MS;
    console.warn(
      `⏸️ [OpenAI] API omitida por ${Math.round(OPENAI_RETRY_MS / 60000)} min (${reason}). Se reintenta sola.`,
    );
  }

  /**
   * Transcripción usando la API de OpenAI (whisper-1).
   * Normalmente da mejor precisión que el modelo local. Devuelve null si no
   * está disponible o falla, para poder hacer fallback al modelo local sin
   * romper el flujo.
   */
  async transcribeWithOpenAI(filePath) {
    if (!this.canUseOpenAI()) return null;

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
          headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
          body: form,
          signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        const errText = await response.text();
        console.error(
          "❌ [OpenAI Whisper] Error de API:",
          response.status,
          errText,
        );
        if (
          response.status === 429 ||
          response.status === 403 ||
          /insufficient_quota|credit_balance_exhausted/.test(errText)
        ) {
          this.disableOpenAI(`HTTP ${response.status}`);
        }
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
   * Refinar texto con LLM. Se salta si no hay key o si OpenAI está bloqueado
   * por falta de créditos (así no se suma otra llamada muerta por audio).
   */
  async refineText(rawText) {
    if (!rawText || !this.canUseOpenAI()) return rawText;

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
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
          },
          body: JSON.stringify({
            model: "gpt-4o",
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            temperature: 0.2,
          }),
          signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS),
        },
      );

      if (!response.ok) {
        if (response.status === 429 || response.status === 403) {
          const errText = await response.text().catch(() => "");
          this.disableOpenAI(`HTTP ${response.status} en refineText`);
          console.error(
            "❌ [OpenAI refineText] Error de API:",
            response.status,
            errText,
          );
        }
        return rawText;
      }
      const data = await response.json();
      return (
        data.choices?.[0]?.message?.content?.trim().replace(/^"|"$/g, "") ||
        rawText
      );
    } catch (err) {
      return rawText;
    }
  }

  // ────────────────────────────────────────────────────────────
  //  Transcripción local (worker)
  // ────────────────────────────────────────────────────────────

  /**
   * Corre Whisper en el worker thread. Delega todo el trabajo pesado
   * (lectura del WAV, carga del modelo e inferencia) para no bloquear el
   * event loop del servidor.
   */
  async transcribeWithNodeLibrary(filePath) {
    console.log(
      "ℹ️ [Transcripción] Usando modelo local (Xenova/whisper) como fallback",
    );
    return this.runLocalTranscription(filePath);
  }

  // ────────────────────────────────────────────────────────────
  //  Flujo principal
  // ────────────────────────────────────────────────────────────

  /**
   * Flujo principal de transcripción de audio (compatible con URLs HTTPS de Cloudinary, Base64 o blobs)
   */
  async transcribeAudio(audioSource) {
    // Si la misma fuente ya se está transcribir, se comparte el resultado en
    // vez de encolar una copia (doble click / reintentos del cliente).
    const inFlight = this.inFlightBySource.get(audioSource);
    if (inFlight) {
      console.log("🔁 [Transcripción] Fuente ya en proceso, reutilizando resultado");
      return inFlight;
    }

    const task = this.transcribeAudioInternal(audioSource);
    this.inFlightBySource.set(audioSource, task);
    const release = () => this.inFlightBySource.delete(audioSource);
    task.then(release, release);

    return task;
  }

  async transcribeAudioInternal(audioSource) {
    const tempDir = os.tmpdir();
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inputFilePath = path.join(tempDir, `input_${unique}.bin`);
    let processedFilePath = null;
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
      processedFilePath = await this.preprocessAudio(inputFilePath);

      // 3. Intentar transcripción con la API de OpenAI primero (más precisa).
      //    Si no hay key, está bloqueada por créditos o falla, se va al modelo
      //    local que corre en el worker thread.
      let finalResult = await this.transcribeWithOpenAI(processedFilePath);
      let usedOpenAI = !!finalResult;

      if (!finalResult) {
        finalResult = await this.transcribeWithNodeLibrary(processedFilePath);
      }

      // 4. Refinamiento opcional del texto (se salta si OpenAI está bloqueado)
      const refinedText = await this.refineText(finalResult.text);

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
      throw error;
    } finally {
      // Limpieza de temporales (siempre, aunque falle). El Set evita borrar
      // dos veces el mismo archivo cuando ffmpeg no corrió y preprocessAudio
      // devolvió el archivo de entrada.
      const temps = new Set([inputFilePath, processedFilePath]);
      for (const tmp of temps) {
        try {
          if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
        } catch (e) {}
      }
    }
  }
}

export default new AudioTranscriptionService();
