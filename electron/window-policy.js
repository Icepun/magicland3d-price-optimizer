// Yetki pencere örneği ve ona atanmış yerel Next sunucusuyla sınırlı.
// Hata ekranı aynı webContents üzerinde açılabilir, her çağrıda URL'yi tekrar denetle.
const origins = new WeakMap();
const allowedPermissions = new Set(["notifications", "clipboard-sanitized-write", "fullscreen"]);

function appOrigin(startUrl) {
  const url = new URL(startUrl);
  if (!["http:", "https:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
    throw new Error("Masaüstü arayüzü yalnız yerel sunucudan açılabilir.");
  }
  return url.origin;
}

function isAppUrl(value, origin) {
  try {
    const url = new URL(value);
    // blob: hedefi de oluşturucusunun origin'ini taşır.
    return (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username && !url.password && url.origin === origin;
  } catch {
    return false;
  }
}

function trustedSender(event) {
  const { sender, senderFrame } = event;
  const origin = origins.get(sender);
  return Boolean(origin && senderFrame && !sender.isDestroyed() &&
    senderFrame === sender.mainFrame && isAppUrl(senderFrame.url, origin));
}

function handleAppIpc(ipcMain, channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trustedSender(event)) throw new Error("Yetkisiz pencere.");
    return handler(event, ...args);
  });
}

function allowPermission(contents, permission, requestingUrl, details) {
  const origin = origins.get(contents);
  return Boolean(origin && allowedPermissions.has(permission) && details.isMainFrame &&
    !contents.isDestroyed() && isAppUrl(contents.getURL(), origin) && isAppUrl(requestingUrl, origin));
}

// Shopify kataloğundaki "Mağazada gör" bağlantısı. Özel alan adları da ayardaki
// tam adla eşleşmeli. Sorgu, ek yol, kullanıcı bilgisi ve farklı port taşınmaz.
function productLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        url.search || url.hash || !/^\/products\/[\p{L}\p{N}_-]+\/?$/u.test(decodeURIComponent(url.pathname)) ||
        !/^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]+$/.test(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

async function openProduct(contents, origin, link, openExternal) {
  const response = await fetch(origin + "/api/shopify/settings", {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Mağaza ayarı okunamadı.");
  const { shopDomain } = await response.json();
  if (typeof shopDomain !== "string" || /[^\p{L}\p{N}.-]/u.test(shopDomain)) return;
  const host = new URL("https://" + shopDomain).hostname;
  if (link.hostname !== host || contents.isDestroyed() || !isAppUrl(contents.getURL(), origin)) return;
  await openExternal(link.href);
}

function protectWindow(contents, startUrl, openExternal, onError) {
  const origin = appOrigin(startUrl);
  origins.set(contents, origin);
  contents.session.setPermissionCheckHandler(allowPermission);
  contents.session.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(allowPermission(wc, permission, details.requestingUrl, details));
  });
  const guard = event => {
    if (!isAppUrl(event.url, origin)) event.preventDefault();
  };
  contents.on("will-frame-navigate", guard);
  contents.on("will-redirect", guard);
  contents.on("will-attach-webview", event => event.preventDefault());
  contents.setWindowOpenHandler(({ url, postBody }) => {
    const link = productLink(url);
    if (link && !postBody && isAppUrl(contents.getURL(), origin)) {
      void openProduct(contents, origin, link, openExternal).catch(() => onError("Mağaza bağlantısı açılamadı."));
    }
    return { action: "deny" };
  });
}

function errorPage(message, error) {
  const text = String(error).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return "data:text/html;charset=utf-8," + encodeURIComponent(
    "<!doctype html><html lang='tr'><meta charset='utf-8'>" +
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">" +
    "<body style='font-family:sans-serif;padding:32px;background:#1B1E2A;color:#fff'>" +
    "<h2>Uygulama başlatılamadı</h2><p>" + message + "</p>" +
    "<pre style='color:#F87171;white-space:pre-wrap'>" + text + "</pre></body></html>"
  );
}

module.exports = { appOrigin, protectWindow, trustedSender, handleAppIpc, errorPage };
