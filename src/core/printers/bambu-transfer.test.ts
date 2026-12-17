/** Uçtan uca sahte soketler. Gerçek ağa veya yazıcıya bağlantı kurulmaz. */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bambuUploadAndPrint, dropBambuConns, getBambuStatus } from "./bambu";
import { PrintTrace } from "./print-start";

const fake = vi.hoisted(() => ({ mqtt: vi.fn(), tls: vi.fn(), net: vi.fn() }));
vi.mock("mqtt", () => ({ default: { connect: fake.mqtt } }));
vi.mock("node:tls", () => ({ connect: fake.tls, createSecureContext: () => ({}) }));
vi.mock("node:net", () => ({ connect: fake.net }));
vi.mock("./status-cache", () => ({ bumpBambuStatus: vi.fn() }));

const host = "test.invalid";
const code = "TEST_SECRET";
const serial = "TEST_A2L";
const file = Buffer.from("test");
const send = (trace?: PrintTrace) => bambuUploadAndPrint(host, code, serial, file, "E30-abc.3mf", { trace });
let ctrl: Socket;
let mqtt: EventEmitter;
let replies: Record<string, string>;
let commands: string[];
let starts: string[];
let onSize: (() => void) | undefined;
let once: Record<string, string>;
let kopma: boolean;

function yanit(komut: string) {
  const deger = once[komut] ?? replies[komut];
  delete once[komut];
  return deger;
}

class Socket extends EventEmitter {
  setTimeout() {}
  getSession() { return Buffer.alloc(1); }
  isSessionReused() { return true; }
  destroy() {}
  write(line: string | Buffer) {
    if (Buffer.isBuffer(line)) {
      if (!kopma) return true;
      kopma = false;
      queueMicrotask(() => this.emit("error", Object.assign(new Error("kopma"), { code: "ECONNRESET" })));
      return false;
    }
    const cmd = line.split(/[ \r]/)[0];
    commands.push(cmd);
    if (cmd === "SIZE") onSize?.();
    if (cmd !== "QUIT") queueMicrotask(() => this.reply(yanit(cmd)));
    return true;
  }
  reply(line: string) {
    if (line === "close") this.emit("close");
    else this.emit("data", Buffer.from(line + "\r\n"));
  }
  end() {
    queueMicrotask(() => {
      this.emit("close");
      ctrl.reply(replies.DONE);
    });
  }
}

function report(state: string) {
  mqtt.emit("message", "report", Buffer.from(JSON.stringify({ print: { gcode_state: state } })));
}

beforeEach(async () => {
  commands = [];
  starts = [];
  onSize = undefined;
  once = {};
  kopma = false;
  replies = { USER: "331 pass", PASS: "230 ok", TYPE: "200 ok", PASV: "227 (0,0,0,0,4,12)",
    STOR: "150 go", DONE: "226 ok", SIZE: "213 4" };
  fake.net.mockImplementation(() => {
    const data = new Socket();
    queueMicrotask(() => data.emit("connect"));
    return data;
  });
  fake.tls.mockImplementation(({ socket }) => {
    const s = new Socket();
    if (!socket) ctrl = s;
    queueMicrotask(() => {
      s.emit("secureConnect");
      if (!socket) s.reply(yanit("WELCOME") ?? "220 welcome");
    });
    return s;
  });
  mqtt = Object.assign(new EventEmitter(), {
    subscribe() {}, end() {}, connected: true,
    publish(_topic: string, payload: string, _opts: unknown, cb?: () => void) {
      const msg = JSON.parse(payload);
      if (msg.print) starts.push(msg.print.command);
      cb?.();
    },
  });
  fake.mqtt.mockReturnValue(mqtt);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const status = getBambuStatus(host, code, serial);
  mqtt.emit("connect");
  report("IDLE");
  await vi.advanceTimersByTimeAsync(200);
  await status;
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  dropBambuConns(host, serial);
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("seçimi doğrulanan dosyanın gerçek adı ile bir kez kaydettikten sonra başlatır", async () => {
  const kaydet = vi.fn(async (ad: string) => {
    expect(ad).toBe("Isik-secim-0123456789");
    expect(commands).toContain("SIZE");
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(starts).toHaveLength(0);
  });
  await bambuUploadAndPrint(host, code, serial, file, "Işık-secim-0123456789.3mf", { beforeStart: kaydet });
  expect(kaydet).toHaveBeenCalledOnce();
  expect(starts).toEqual(["project_file"]);
});

it("aktarım boyutu yanlışsa seçim kaydetmez ve baskı başlatmaz", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  replies.SIZE = "213 3";
  const kaydet = vi.fn();
  await expect(bambuUploadAndPrint(host, code, serial, file, "E30.3mf", { beforeStart: kaydet })).rejects.toThrow();
  expect(kaydet).not.toHaveBeenCalled();
  expect(starts).toHaveLength(0);
});

it("kontrol oturumunu tekrar kullanıp önce dosya boyutunu sorar", async () => {
  const trace = new PrintTrace();
  onSize = () => expect(starts).toHaveLength(0);
  await send(trace);
  expect(commands).toEqual(["USER", "PASS", "TYPE", "PASV", "STOR", "SIZE", "QUIT"]);
  expect(starts).toEqual(["project_file"]);
  expect(trace.result()).toMatchObject({ yuklemeSayisi: 1, aktarilanBayt: 4, sonAsama: "baslatma", asamaMs: {
    baglanti: expect.any(Number), oturum: expect.any(Number), dosyaDogrulama: expect.any(Number),
  } });
});

it.each([
  ["PASS", "close"], ["PASS", "530 " + code], ["STOR", "200 stray"], ["DONE", "150 pending"],
  ["DONE", "426 interrupted"], ["SIZE", "213 3"], ["SIZE", "213 4.0"], ["SIZE", "550 missing"],
])("hatalı %s yanıtında komut göndermez, erişim kodunu kaydetmez", async (cmd, response) => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  replies[cmd] = response;
  await expect(send()).rejects.toThrow(/FTP|aktarım|boyutu/);
  expect(starts).toHaveLength(0);
  expect(JSON.stringify(log.mock.calls)).not.toContain(code);
});

it.each(["WELCOME", "USER", "PASS", "TYPE", "PASV"])("A2L geçici %s 421 cevabından sonra tek dosya ve tek başlangıç", async adim => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  once[adim] = "421 " + code;
  const trace = new PrintTrace();
  await send(trace);
  expect(trace.attempts).toBe(2);
  expect(commands.filter(c => c === "STOR")).toHaveLength(1);
  expect(starts).toEqual(["project_file"]);
  expect(JSON.stringify(log.mock.calls)).not.toContain(code);
});

it("A2L hizmeti iki kez kapatırsa üçüncü bağlantı veya başlatma yapılmaz", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  replies.WELCOME = "421 Closing";
  const trace = new PrintTrace();
  await expect(send(trace)).rejects.toThrow(/geçici/);
  expect(trace.attempts).toBe(2);
  expect(commands).not.toContain("STOR");
  expect(starts).toEqual([]);
});

it.each(["oturum", "veri"])("%s kopmasında yalnız FTP yenilenir, bir kez başlar", async asama => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  if (asama === "oturum") once.PASS = "close";
  else kopma = true;
  const trace = new PrintTrace();
  const tekrar = vi.fn();
  await bambuUploadAndPrint(host, code, serial, file, "E30-abc.3mf", { onRetry: tekrar, trace });
  expect(tekrar).toHaveBeenCalledWith(2, 2);
  expect(tekrar).toHaveBeenCalledOnce();
  expect(trace.attempts).toBe(2);
  expect(commands.filter(c => c === "STOR")).toHaveLength(asama === "oturum" ? 1 : 2);
  expect(commands.filter(c => c === "SIZE")).toHaveLength(1);
  expect(starts).toEqual(["project_file"]);
});

it.each(["213 4", "213 2"])("226 sonrası boyut yanıtı kaybolursa yalnız SIZE tekrarlanır (%s)", async size => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  once.SIZE = "close";
  replies.SIZE = size;
  const trace = new PrintTrace();
  if (size === "213 4") await send(trace);
  else await expect(send(trace)).rejects.toThrow(/boyutu/);
  expect(trace.attempts).toBe(1);
  expect(commands.filter(c => c === "STOR")).toHaveLength(1);
  expect(commands.filter(c => c === "SIZE")).toHaveLength(2);
  expect(starts).toEqual(size === "213 4" ? ["project_file"] : []);
});

it("kopma sırasında yazıcı meşgul olursa dosya tekrar yollanmaz", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  kopma = true;
  await expect(bambuUploadAndPrint(host, code, serial, file, "E30-abc.3mf", {
    onRetry: () => report("RUNNING"),
  })).rejects.toThrow(/boşta/);
  expect(commands.filter(c => c === "STOR")).toHaveLength(1);
  expect(starts).toEqual([]);
});

it("açık giriş reddinde tekrar denenmez", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  replies.PASS = "530 denied";
  await expect(send()).rejects.toThrow(/FTP/);
  expect(commands).toEqual(["USER", "PASS"]);
  expect(starts).toHaveLength(0);
});

it("SIZE desteklenmiyorsa başarılı aktarım yanıtıyla uyumluluğu korur", async () => {
  replies.SIZE = "502 unsupported";
  const trace = new PrintTrace();
  await send(trace);
  expect(trace.result().boyutSorgusuDesteksiz).toBe(true);
  expect(starts).toEqual(["project_file"]);
});

it("Bambu dosya boyutunu doğrularken uykuya geçerse başlatma yayımlanmaz", async () => {
  onSize = () => { vi.stubGlobal("__MLHUB_POWER_GEN__", 2); };
  await expect(send()).rejects.toThrow(/uyku/);
  expect(starts).toHaveLength(0);
});

it("aktarım sırasında başka baskı başlarsa ikinci komut çıkmaz", async () => {
  onSize = () => report("RUNNING");
  await expect(send()).rejects.toThrow(/boşta/);
  expect(starts).toHaveLength(0);
});

it("SIZE sırasında MQTT koparsa yeni durum raporunu bekler, tekrar yüklemeden bir kez başlatır", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  onSize = () => mqtt.emit("close");
  const bekle = vi.fn();
  const is = bambuUploadAndPrint(host, code, serial, file, "Delorean.3mf", { onReconnect: bekle });
  await vi.advanceTimersByTimeAsync(5500);
  expect(bekle).toHaveBeenCalledOnce();
  mqtt.emit("connect");
  mqtt.emit("message", "report", Buffer.from('{"print":{"nozzle_temper":24}}'));
  await vi.advanceTimersByTimeAsync(1200);
  expect(starts).toEqual([]);
  report("IDLE");
  await vi.advanceTimersByTimeAsync(200);
  await is;
  expect(commands.filter(c => c === "STOR")).toHaveLength(1);
  expect(starts).toEqual(["project_file"]);
});

it.each(["sessiz", "meşgul", "uyku", "ayar değişti", "iptal"])(
  "kopuş sonrası %s ise gecikmeli baskı başlatmaz", async neden => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const controller = new AbortController();
    onSize = () => mqtt.emit("offline");
    const sonuc = bambuUploadAndPrint(host, code, serial, file, "Delorean.3mf", { signal: controller.signal });
    const hata = expect(sonuc).rejects.toThrow(/komut gönderilmedi|baskı komutu gönderilmedi/i);
    await vi.advanceTimersByTimeAsync(5100);
    if (neden === "uyku") vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
    if (neden === "ayar değişti") dropBambuConns(host, serial);
    if (neden === "iptal") controller.abort();
    mqtt.emit("connect");
    if (neden !== "sessiz") report(neden === "meşgul" ? "RUNNING" : "IDLE");
    await vi.advanceTimersByTimeAsync(16000);
    await hata;
    report("IDLE");
    await vi.advanceTimersByTimeAsync(2000);
    expect(starts).toEqual([]);
    expect(commands.filter(c => c === "STOR")).toHaveLength(1);
  },
);
