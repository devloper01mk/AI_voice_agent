/**
 * probe-sarvam-stt — live connectivity check for Sarvam STT WebSocket.
 *
 * Usage (from repo root):
 *   set -a && source .env && set +a && pnpm --filter @workspace/scripts run probe-sarvam-stt
 *
 * Exits 0 when handshake + transcribe succeed; 1 on failure.
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const ENV_PATH = path.join(ROOT, ".env");

function loadDotEnv(filePath: string): void {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = val;
  }
}

function writeWavPcm16(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** ~0.5s of low-level tone so Sarvam has non-silent audio to process. */
function makeProbePcm16(): Buffer {
  const sampleRate = 16000;
  const durationSec = 0.5;
  const samples = Math.floor(sampleRate * durationSec);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const sample = Math.round(4000 * Math.sin(2 * Math.PI * 440 * t));
    pcm.writeInt16LE(sample, i * 2);
  }
  return pcm;
}

const SARVAM_STT_WS_BASE = "wss://api.sarvam.ai/speech-to-text/ws?model=saaras:v3";
const HANDSHAKE_MS = 8000;
const RESPONSE_MS = Number(process.env.SARVAM_STT_RESPONSE_TIMEOUT_MS ?? "12000");

async function probe(language = "en-IN"): Promise<void> {
  loadDotEnv(ENV_PATH);
  const apiKey = process.env.SARVAM_API_KEY?.trim();
  if (!apiKey) {
    console.error("FAIL: SARVAM_API_KEY is not set (.env missing or empty)");
    process.exit(1);
  }

  const pcm = makeProbePcm16();
  const wav = writeWavPcm16(pcm, 16000);
  const wavB64 = wav.toString("base64");
  const url = `${SARVAM_STT_WS_BASE}&language-code=${encodeURIComponent(language)}`;

  console.log(`Probing Sarvam STT WS (${language})…`);
  console.log(`  URL: ${SARVAM_STT_WS_BASE}&language-code=…`);
  console.log(`  Response timeout: ${RESPONSE_MS}ms`);

  const started = Date.now();

  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { "api-subscription-key": apiKey },
      handshakeTimeout: HANDSHAKE_MS,
    });

    let payloadSent = false;
    let settled = false;
    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(respTimer);
      if (err) reject(err);
      else resolve();
    };

    const respTimer = setTimeout(() => {
      try { ws.terminate(); } catch { /* ignore */ }
      finish(new Error(`no STT response within ${RESPONSE_MS}ms`));
    }, RESPONSE_MS);

    ws.on("open", () => {
      const handshakeMs = Date.now() - started;
      console.log(`  Handshake: OK (${handshakeMs}ms)`);
      ws.send(
        JSON.stringify({
          audio: { data: wavB64, encoding: "audio/wav", sample_rate: 16000 },
          language_code: language,
        }),
      );
      payloadSent = true;
    });

    ws.on("message", (raw) => {
      const text = raw.toString();
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        finish(new Error(`non-JSON response: ${text.slice(0, 200)}`));
        return;
      }
      const data = parsed["data"] as Record<string, unknown> | undefined;
      const transcript =
        (typeof parsed["transcript"] === "string" ? parsed["transcript"] : null) ??
        (typeof data?.["transcript"] === "string" ? (data["transcript"] as string) : null) ??
        "";
      const totalMs = Date.now() - started;
      console.log(`  Transcript: ${transcript ? JSON.stringify(transcript) : "(empty)"}`);
      console.log(`  Total: ${totalMs}ms`);
      if (!payloadSent) {
        finish(new Error("received message before payload sent"));
        return;
      }
      console.log("OK: Sarvam STT WebSocket is reachable and responded.");
      finish(null);
    });

    ws.on("error", (err) => {
      finish(err);
    });

    ws.on("close", (code, reason) => {
      if (!settled && code !== 1000 && code !== 1005) {
        finish(
          new Error(
            `socket closed before response (code=${code}, reason=${reason.toString() || "—"})`,
          ),
        );
      }
    });
  }).catch((err: Error) => {
    console.error(`FAIL: ${err.message}`);
    console.error(
      "  Tips: verify SARVAM_API_KEY, STT quota on sarvam.ai, and outbound wss to api.sarvam.ai",
    );
    process.exit(1);
  });
}

const lang = process.argv[2] ?? process.env.AGENT_LANGUAGE ?? "en-IN";
void probe(lang);
