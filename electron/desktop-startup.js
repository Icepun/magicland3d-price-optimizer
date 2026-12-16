// Bir süreçte tek Next sunucusu. Aynı anda gelen açma istekleri aynı
// pencereyi bekler. Pencere yok edilirse yeni pencere mevcut portu kullanır.
function windowLauncher(startServer, openWindow) {
  let url;
  let opening;
  return function launch() {
    if (!opening) {
      opening = (async () => {
        url ??= await startServer();
        await openWindow(url);
      })().finally(() => { opening = undefined; });
    }
    return opening;
  };
}

// Kapatılan pencereyi 15. saniyede tepsiden tekrar açma. Gerçek bir
// ready-to-show gelmezse yedek zamanlayıcı pencereyi yalnız bir kez gösterir.
function showWhenReady(win) {
  function cancel() {
    clearTimeout(timer);
    win.removeListener("ready-to-show", show);
    for (const event of events) win.removeListener(event, cancel);
  }
  function show() {
    cancel();
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  }
  const events = ["show", "hide", "minimize", "close", "closed"];
  const timer = setTimeout(show, 15_000);
  win.once("ready-to-show", show);
  for (const event of events) win.once(event, cancel);
}

async function loadWindow(win, url) {
  let timer;
  try {
    await Promise.race([
      win.loadURL(url),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("loadURL 30sn'de yanıt vermedi — server kilitli olabilir")), 30_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function warmStartup(baseUrl) {
  await Promise.allSettled(["/api/dashboard", "/api/notifications"].map(async path => {
    const response = await fetch(baseUrl + path, {
      headers: { "x-mlhub-isitma": "1" },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel();
  }));
}

module.exports = { windowLauncher, showWhenReady, loadWindow, warmStartup };
