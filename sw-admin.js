/* Finanvô Admin — service worker só do painel admin (escopo /admin.html).
   Serve para o admin poder ser instalado no celular como um app próprio.
   Não guarda nada em cache: o admin mostra dados sensíveis e precisa estar sempre atualizado. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => new Response(
    '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Finanvô Admin</title><body style="font-family:system-ui,sans-serif;background:#0d1117;color:#e2e8f0;padding:32px;text-align:center">' +
    '<h2>Sem internet</h2><p>O admin do Finanvô precisa de conexão. Tente de novo quando a internet voltar.</p></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } })));
});
