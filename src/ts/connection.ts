import { mkdirSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { defaultClientShouldRetry, Client, generateIdentity, parseIdentity } from "@honeybbq/teamspeak/client";
import { updateClient } from "@honeybbq/teamspeak";
import type { Config } from "../config.js";


const IDENTITY_FILE = "identity.txt";

/** Загружает identity бота из dataDir или создаёт новую и сохраняет. */
export async function loadOrCreateIdentity(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, IDENTITY_FILE);
  try {
    const exported = readFileSync(file, "utf8").trim();
    if (!exported) throw new Error("пустой файл");
    return await parseIdentity(exported);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`Восстановите ${file} из резервной копии и перезапустите бота`, { cause: error });
    }
  }
  console.log("[identity] Генерирую новую identity (уровень безопасности 8)...");
  const identity = await generateIdentity(8);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temp, identity.export(), { mode: 0o600, flag: "wx", flush: true });
  try {
    linkSync(temp, file);
  } finally {
    unlinkSync(temp);
  }
  return identity;
}

export interface ConnectOptions {
  readonly config: Config;
  /** Вызывается при каждом успешном подключении (в т.ч. после переподключения). */
  readonly onConnected?: (client: Client, reconnected: boolean) => void;
  /** Вызывается при разрыве соединения. */
  readonly onDisconnected?: (willReconnect: boolean) => void;
}

/**
 * Подключает бота к серверу как голосового клиента.
 * Переподключение делает сам teamspeak-js (defaultClientShouldRetry учитывает anti-flood).
 */
export async function connectBot({ config, onConnected, onDisconnected }: ConnectOptions): Promise<Client> {
  const identity = await loadOrCreateIdentity(config.dataDir);

  const client = new Client(identity, config.host, config.nickname, {
    serverPassword: config.serverPassword,
    defaultChannel: config.channel,
    defaultChannelPassword: config.channelPassword,
    privilegeKey: config.privilegeKey,
    reconnect: { shouldRetry: defaultClientShouldRetry },
  });

  let generation = 0;
  client.on("connected", ({ reconnected }) => {
    console.log(`[ts] ${reconnected ? "Переподключено" : "Подключено"}: ${client.address}`);
    // Сервер ретранслирует наш голос, только если у нас «есть микрофон» и он не в муте.
    void updateClient(client, {
      isInputMuted: false,
      hasInputHardware: true,
      isOutputMuted: false,
      hasOutputHardware: true,
    }).catch((error) => console.warn("[ts] updateClient:", (error as Error).message));
    const current = ++generation;
    void client.view.whenReady({ signal: AbortSignal.timeout(10_000) })
      .then(() => {
        if (current === generation) onConnected?.(client, reconnected);
      })
      .catch((error) => {
        if (current !== generation) return;
        console.error("[ts] Канал недоступен", error);
        void client.disconnect().catch(() => undefined);
      });
  });

  client.on("disconnected", ({ error, willReconnect }) => {
    console.error(`[ts] Отключено: ${error?.message ?? "чисто"}${willReconnect ? " (переподключаюсь)" : ""}`);
    generation++;
    onDisconnected?.(willReconnect);
  });

  await client.connect();
  return client;
}
