/**
 * Finanvô — Cloudflare Worker
 * Recebe webhooks do Hotmart e atualiza o plano no Firebase Firestore
 */

// ── Rate limit: máx 20 requisições por IP a cada 60 segundos ────────
// Usa KV do Cloudflare (configure: wrangler kv namespace create "RATE_LIMIT_KV")
// Se KV não estiver configurado, rate limit é ignorado (graceful degradation).
async function checkRateLimit(env, ip) {
  if (!env.RATE_LIMIT_KV) return true; // KV não configurado → permite
  const key = `rl:${ip}`;
  try {
    const raw = await env.RATE_LIMIT_KV.get(key);
    const count = raw ? parseInt(raw) : 0;
    if (count >= 20) return false; // bloqueado
    // Incrementa contador; expira em 60s
    await env.RATE_LIMIT_KV.put(key, String(count + 1), { expirationTtl: 60 });
    return true;
  } catch (_) {
    return true; // em caso de erro no KV, permite a requisição
  }
}

const CORS_ALLOWED = [
  'https://appfinanvo.com.br',
  'https://claude.ai',
];

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowed = CORS_ALLOWED.includes(origin) ? origin : CORS_ALLOWED[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

export default {
  // Lembretes automáticos: cron diário (ver wrangler.toml)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(rodarLembretes(env, { enviar: true }).catch(e => console.error('[lembretes]', e.message)));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/lembretes-previa' && request.method === 'POST') return handleLembretesPrevia(request, env);

    // OPTIONS preflight
    if (request.method === 'OPTIONS') {
      // /set-admin aceita qualquer origin (protegido por ADMIN_SECRET)
      if (url.pathname === '/set-admin') {
        return new Response(null, { status: 204, headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        }});
      }
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    // ── C3 FIX: Endpoint /ativar-pendente ────────────────────────────
    // Chamado pelo app quando o usuário faz login e há um plano pendente.
    // Autentica via Firebase ID token; ativa o plano pendente no perfil.
    if (url.pathname === '/ativar-pendente' && request.method === 'POST') {
      return handleAtivarPendente(request, env);
    }

    // ── Endpoint /set-admin ─────────────────────────────────────────
    // Define custom claim admin:true em um usuário Firebase.
    // Protegido por ADMIN_SECRET (env var). Uso único de setup.
    // POST { secret: "...", email: "..." }
    if (url.pathname === '/set-admin' && request.method === 'POST') {
      return handleSetAdmin(request, env);
    }

    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });

    // I6 FIX: rate limit por IP — evita flood/abuso do webhook
    const ip = request.headers.get('CF-Connecting-IP')
            || request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim()
            || 'unknown';
    const allowed = await checkRateLimit(env, ip);
    if (!allowed) {
      return new Response('Too Many Requests', {
        status: 429,
        headers: { 'Retry-After': '60' }
      });
    }

    // Ler body como texto para validar HMAC antes de parsear
    const rawBody = await request.text();

    // ── Validação HMAC-SHA1 do Hotmart ───────────────────────────────
    // Hotmart envia X-Hotmart-Webhook-Token com HMAC-SHA1(hottok, rawBody)
    // Falha fechado: sem o segredo configurado, nenhum webhook é aceito.
    if (!env.HOTMART_HOTTOK) {
      console.error('HOTMART_HOTTOK não configurado — webhook recusado');
      return new Response('Server misconfigured', { status: 500 });
    }
    const signature = request.headers.get('X-Hotmart-Webhook-Token') || '';
    if (signature) {
      // Validar HMAC apenas se o header estiver presente
      const isValid = await verifyHmac(env.HOTMART_HOTTOK, rawBody, signature);
      if (!isValid) return new Response('Unauthorized', { status: 401 });
    } else {
      // hottok aceito somente pelo header X-HOTMART-HOTTOK (nunca pela URL),
      // comparado em tempo constante.
      const hottok = request.headers.get('X-HOTMART-HOTTOK') || '';
      if (!hottok || !(await timingSafeEqualStr(hottok, env.HOTMART_HOTTOK))) {
        return new Response('Unauthorized', { status: 401 });
      }
    }

    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }

    const evento = payload.event || payload.data?.event;
    const compra = payload.data?.purchase || payload.purchase;
    const produto = payload.data?.product || payload.product;
    const comprador = payload.data?.buyer || payload.buyer;
    const email = comprador?.email;

    if (!email || !evento) return new Response('OK', { status: 200 });

    const ATIVAR   = ['PURCHASE_APPROVED','PURCHASE_COMPLETE','SUBSCRIPTION_REACTIVATED','PURCHASE_REACTIVATED'];
    const CANCELAR = ['PURCHASE_CANCELED','PURCHASE_REFUNDED','SUBSCRIPTION_CANCELLATION','PURCHASE_CHARGEBACK'];

    // ── Pacote extra de IA (compra avulsa): soma conversas no saldo da pessoa ──
    // O produto é configurado no painel admin (admin_config/pacoteIA: produtoId, qtd, ativo).
    try {
      const idsPac = [produto?.id, produto?.ucode].filter(x => x !== undefined && x !== null && x !== '').map(String);
      if (idsPac.length) {
        const cfgPac = await lerPacoteIA(env);
        if (cfgPac && cfgPac.produtoId && idsPac.includes(cfgPac.produtoId)) {
          if (evento === 'PURCHASE_APPROVED' || evento === 'PURCHASE_COMPLETE') {
            await creditarPacoteIA(env, email, cfgPac.qtd, compra?.transaction || '');
          } else if (evento === 'PURCHASE_REFUNDED' || evento === 'PURCHASE_CHARGEBACK') {
            await creditarPacoteIA(env, email, -cfgPac.qtd, (compra?.transaction || '') + '-estorno');
          }
          return new Response('OK - pacote de IA', { status: 200 });
        }
      }
    } catch (e) {
      console.error('pacote IA:', e.message);
      return new Response('Erro: ' + e.message, { status: 500 });
    }

    // Detectar plano pelo ID do produto (mais confiável que pelo nome)
    const MAPA_PRODUTO = {
      'U108262502C': 'pro',      // Básico
      'U108265754P': 'familia',  // Família
      'A108265910E': 'premium',  // Premium
      // HOTMART: quando o produto Empresarial existir, ponha o código dele aqui, por exemplo:
      // 'X000000000X': 'empresarial',
    };
    const prodId = String(produto?.id || produto?.ucode || '');
    let plano = MAPA_PRODUTO[prodId] || null;

    // Fallback pelo nome (cuidado: checar basic/pro ANTES de famil para evitar
    // que "Básico — Controle Financeiro Familiar" seja classificado como família)
    if (!plano) {
      const nome = (produto?.name || '').toLowerCase();
      // v6.03 Empresarial primeiro: o nome pode ter "pro" (ex.: "Profissional") e cairia no Básico
      if (nome.includes('empresarial'))                                    plano = 'empresarial';
      else if (nome.includes('premium'))                                        plano = 'premium';
      else if (nome.includes('basic') || nome.includes('básic') || nome.includes('pro')) plano = 'pro';
      else if (nome.includes('famil'))                                     plano = 'familia';
    }

    if (!plano && !CANCELAR.includes(evento)) return new Response('OK - produto não mapeado', { status: 200 });

    try {
      if (ATIVAR.includes(evento))   await setPlano(env, email, plano, compra);
      if (CANCELAR.includes(evento)) await setPlano(env, email, 'gratuito', compra);
      // Indique e Ganhe: o indicador só ganha depois que o pagamento do indicado foi
      // CONFIRMADO e o prazo de garantia passou (PURCHASE_COMPLETE). Estorno/chargeback
      // depois disso desfaz o bônus.
      if (evento === 'PURCHASE_COMPLETE') await recompensarIndicacao(env, email);
      if (evento === 'PURCHASE_REFUNDED' || evento === 'PURCHASE_CHARGEBACK') await revogarIndicacao(env, email);
    } catch(e) {
      console.error(e.message);
      return new Response('Erro: ' + e.message, { status: 500 });
    }

    return new Response('OK', { status: 200 });
  }
};

// ── C3 FIX: Ativar plano pendente quando usuário cria conta após a compra ──
// O app chama POST /ativar-pendente com { idToken } após login.
// O worker verifica o token, lê planos_pendentes e aplica o plano.
async function handleAtivarPendente(request, env) {
  // Antes este nome não existia e a rota quebrava em toda chamada (o app via erro).
  const CORS_HEADERS = corsHeaders(request);
  let body;
  try { body = await request.json(); } catch {
    return new Response('Invalid JSON', { status: 400, headers: CORS_HEADERS });
  }

  const idToken = body.idToken || request.headers.get('Authorization')?.replace('Bearer ', '');
  if (!idToken) return new Response('Missing idToken', { status: 401, headers: CORS_HEADERS });

  // Verificar token Firebase
  const uid = await verifyFirebaseToken(idToken, env.FIREBASE_PROJECT_ID);
  if (!uid) return new Response('Unauthorized', { status: 401, headers: CORS_HEADERS });

  try {
    const token = await getToken(env);

    // Buscar email do usuário
    const r1 = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`,
      { method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: [uid] }) }
    );
    const d1 = await r1.json();
    const email = d1.users?.[0]?.email;
    if (!email) return new Response('User not found', { status: 404, headers: CORS_HEADERS });

    // Só ativa compra pendente para quem provou ser dono do e-mail. Sem isso, qualquer
    // pessoa criava conta com o e-mail de um comprador e ficava com o plano dele.
    if (d1.users[0].emailVerified !== true) {
      return new Response(JSON.stringify({ ok: false, msg: 'email_nao_verificado' }), {
        status: 403, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    // Buscar plano pendente (chave normalizada em minúsculas, igual às regras do Firestore)
    const key = email.toLowerCase().replace(/[.@]/g, '_');
    const r2 = await fetch(
      `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/planos_pendentes/${key}`,
      { headers: { 'Authorization': 'Bearer ' + token } }
    );
    if (r2.status === 404) {
      return new Response(JSON.stringify({ ok: true, msg: 'sem_pendente' }), {
        status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }
    if (!r2.ok) throw new Error('Falha ao ler o plano pendente (HTTP ' + r2.status + ')');
    const d2 = await r2.json();
    const plano = d2.fields?.plano?.stringValue;
    if (!plano || plano === 'gratuito') {
      return new Response(JSON.stringify({ ok: true, msg: 'sem_pendente' }), {
        status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
      });
    }

    // Aplicar plano no perfil do usuário
    const planoExpira = d2.fields?.planoExpira?.stringValue || null;
    const maskFields = ['plano', 'planoAtualizadoEm', 'planoExpira', 'origemPlano'];
    const maskQuery  = maskFields.map(f => `updateMask.fieldPaths=${f}`).join('&');
    const fields = {
      plano:             { stringValue: plano },
      planoAtualizadoEm: { stringValue: new Date().toISOString() },
      planoExpira:       planoExpira ? { stringValue: planoExpira } : { nullValue: null },
      origemPlano:       { stringValue: 'hotmart' } // plano pendente só nasce de compra real
    };

    const rPerfil = await fetch(
      `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${uid}?${maskQuery}`,
      { method: 'PATCH', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields }) }
    );
    // Se o perfil não foi atualizado, a pendência fica para nova tentativa (não se perde a compra).
    if (!rPerfil.ok) throw new Error('Falha ao gravar o plano no perfil (HTTP ' + rPerfil.status + ')');

    // Remover plano pendente — só depois que o perfil foi gravado com sucesso
    await fetch(
      `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/planos_pendentes/${key}`,
      { method: 'DELETE', headers: { 'Authorization': 'Bearer ' + token } }
    );

    // Atualizar planoDono em famílias se necessário
    await atualizarPlanoDono(env, token, uid, plano);

    return new Response(JSON.stringify({ ok: true, plano, msg: 'ativado' }), {
      status: 200, headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' }
    });
  } catch(e) {
    console.error('[ativar-pendente]', e.message);
    return new Response('Erro: ' + e.message, { status: 500, headers: CORS_HEADERS });
  }
}

// ── Verificar Firebase ID token via Google Public Keys ──────────────
async function verifyFirebaseToken(idToken, projectId) {
  try {
    // Decodificar header e payload (sem verificar assinatura aqui — usamos a API do Firebase)
    const r = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyCy4hUoPKlAuutoSZhliLetovHr9EK1JvA`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }) }
    );
    const d = await r.json();
    if (d.error || !d.users?.length) return null;
    return d.users[0].localId;
  } catch { return null; }
}

const FS_BASE = env => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;

async function lerPacoteIA(env) {
  const token = await getToken(env);
  const r = await fetch(FS_BASE(env) + '/admin_config/pacoteIA', { headers: { 'Authorization': 'Bearer ' + token } });
  if (!r.ok) return null; // sem configuração: tudo segue como antes
  const f = (await r.json()).fields || {};
  const ativo = f.ativo ? f.ativo.booleanValue !== false : true;
  const produtoId = f.produtoId ? String(f.produtoId.stringValue || '') : '';
  const qtd = f.qtd ? Number(f.qtd.integerValue || f.qtd.doubleValue || 0) : 50;
  if (!ativo || !produtoId || !(qtd > 0)) return null;
  return { produtoId, qtd };
}

// Soma (ou tira, no estorno) conversas no saldo. Cada transação só vale uma vez (a Hotmart repete avisos).
async function creditarPacoteIA(env, email, qtd, transacao) {
  const token = await getToken(env);
  const H = { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' };
  const base = FS_BASE(env);
  const r1 = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`, {
    method: 'POST', headers: H, body: JSON.stringify({ email: [email] })
  });
  const uid = (await r1.json()).users?.[0]?.localId;
  const proj = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;
  const marca = String(transacao || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
  const writes = [];
  if (marca) writes.push({ update: { name: `${proj}/pacotes_processados/${marca}`, fields: { email: { stringValue: email }, qtd: { integerValue: String(qtd) }, em: { stringValue: new Date().toISOString() }, semConta: { booleanValue: !uid } } }, currentDocument: { exists: false } });
  if (uid) {
    writes.push({
      update: { name: `${proj}/iaExtra/${uid}`, fields: { uid: { stringValue: uid } } },
      updateMask: { fieldPaths: ['uid'] },
      updateTransforms: [{ fieldPath: 'saldo', increment: { integerValue: String(qtd) } }]
    });
  }
  const r = await fetch(base + ':commit', { method: 'POST', headers: H, body: JSON.stringify({ writes }) });
  if (!r.ok) {
    const txt = await r.text().catch(() => '');
    if (r.status === 409 || /ALREADY_EXISTS|FAILED_PRECONDITION/.test(txt)) return; // transação já processada: não soma duas vezes
  }
  if (!r.ok) throw new Error('Falha ao gravar o pacote (HTTP ' + r.status + ')');
}

async function setPlano(env, email, plano, compra) {
  const token = await getToken(env);

  // Buscar UID pelo email
  const r1 = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: [email] })
  });
  // Se a busca da conta falhar, devolve erro para a Hotmart reenviar o aviso
  // (antes seguia como se a pessoa não tivesse conta).
  if (!r1.ok) throw new Error('Falha ao buscar a conta (HTTP ' + r1.status + ')');
  const d1 = await r1.json();
  const uid = d1.users?.[0]?.localId;

  // Calcular data de expiração do plano
  const planoExpira = calcularExpiracao(plano, compra);

  const fields = {
    plano:             { stringValue: plano },
    planoAtualizadoEm: { stringValue: new Date().toISOString() },
    planoExpira:       planoExpira ? { stringValue: planoExpira } : { nullValue: null },
    // Só o webhook grava 'hotmart': o painel admin conta como "pago" apenas quem tem esta marca
    origemPlano:       { stringValue: 'hotmart' }
  };

  const maskFields = ['plano', 'planoAtualizadoEm', 'planoExpira', 'origemPlano'];
  const maskQuery  = maskFields.map(f => `updateMask.fieldPaths=${f}`).join('&');

  if (uid) {
    // Usuário já tem conta — atualiza direto
    const rPerfil = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/users/${uid}?${maskQuery}`, {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields })
    });
    // Só responde OK para a Hotmart se o plano foi gravado de verdade; senão ela reenvia.
    if (!rPerfil.ok) throw new Error('Falha ao gravar o plano no perfil (HTTP ' + rPerfil.status + ')');

    // ── PEN-02: Atualizar planoDono em familias onde este usuário é dono ──
    // Busca todas as famílias onde donoUid == uid e atualiza planoDono
    await atualizarPlanoDono(env, token, uid, plano);
  } else {
    // Usuário ainda não criou conta — salva como pendente
    const key = email.toLowerCase().replace(/[.@]/g, '_');
    const rPend = await fetch(`https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/planos_pendentes/${key}`, {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { ...fields, email: { stringValue: email } } })
    });
    if (!rPend.ok) throw new Error('Falha ao gravar o plano pendente (HTTP ' + rPend.status + ')');
  }
}

// ── Atualiza planoDono nas famílias onde o usuário é dono ───────────
// Cloudflare Workers não suporta queries Firestore com filtro diretamente
// via REST sem índice — usamos collectionGroup query via REST v1
async function atualizarPlanoDono(env, token, uid, plano) {
  try {
    // Query: familias WHERE donoUid == uid
    const queryBody = {
      structuredQuery: {
        from: [{ collectionId: 'familias', allDescendants: false }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'donoUid' },
            op: 'EQUAL',
            value: { stringValue: uid }
          }
        },
        limit: 20
      }
    };
    const qr = await fetch(
      `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`,
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(queryBody)
      }
    );
    const rows = await qr.json();

    // Atualiza cada família encontrada
    await Promise.all((rows || []).map(async row => {
      const name = row.document?.name;
      if (!name) return;
      await fetch(`${name}?updateMask.fieldPaths=planoDono`, {
        method: 'PATCH',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: { planoDono: { stringValue: plano } } })
      });
    }));
  } catch(e) {
    // Não bloquear o fluxo principal se a atualização de família falhar
    console.warn('atualizarPlanoDono falhou:', e.message);
  }
}

/**
 * Calcula a data de expiração do plano com base nos dados da compra Hotmart.
 *
 * Prioridade:
 *  1. compra.date_next_charge  — próxima cobrança (assinaturas recorrentes)
 *  2. compra.recurrency_period — período em meses + data da compra
 *  3. Fallback: +31 dias a partir de agora (plano vitalício ou dado ausente)
 *
 * Para plano == 'gratuito' (cancelamento), retorna null (sem expiração).
 */
function calcularExpiracao(plano, compra) {
  if (plano === 'gratuito') return null;

  // 1) Próxima cobrança já conhecida pela Hotmart
  const nextCharge = compra?.date_next_charge;
  if (nextCharge) {
    // Pode vir como timestamp ms ou ISO string
    const d = typeof nextCharge === 'number'
      ? new Date(nextCharge)
      : new Date(nextCharge);
    if (!isNaN(d.getTime())) return d.toISOString();
  }

  // 2) Calcular a partir da data da compra + período de recorrência
  const recurrencyPeriod = compra?.recurrency_period; // em meses (ex: 1, 3, 12)
  const orderDateRaw = compra?.order_date || compra?.approved_date;
  if (recurrencyPeriod && orderDateRaw) {
    const base = typeof orderDateRaw === 'number'
      ? new Date(orderDateRaw)
      : new Date(orderDateRaw);
    if (!isNaN(base.getTime())) {
      base.setMonth(base.getMonth() + Number(recurrencyPeriod));
      return base.toISOString();
    }
  }

  // 3) Fallback: 31 dias a partir de agora
  const fallback = new Date();
  fallback.setDate(fallback.getDate() + 31);
  return fallback.toISOString();
}

// ── Validação HMAC-SHA1 do Hotmart ──────────────────────────────────
// Hotmart envia X-Hotmart-Webhook-Token = HMAC-SHA1(hottok, corpo)
// Comparação de strings em tempo constante: compara os SHA-256 das duas,
// que têm sempre o mesmo tamanho, sem sair do laço no primeiro byte diferente.
async function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b)))
  ]);
  const va = new Uint8Array(ha), vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

async function verifyHmac(secret, body, signature) {
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw', enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-1' },
      false, ['sign']
    );
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(body));
    const computed = Array.from(new Uint8Array(mac))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    // Comparação em tempo constante básica
    if (computed.length !== signature.length) return false;
    let diff = 0;
    for (let i = 0; i < computed.length; i++) {
      diff |= computed.charCodeAt(i) ^ signature.charCodeAt(i);
    }
    return diff === 0;
  } catch { return false; }
}

async function getToken(env, escopo) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => btoa(JSON.stringify(o)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  const sig = b64({ alg:'RS256', typ:'JWT' }) + '.' + b64({
    iss: env.FIREBASE_CLIENT_EMAIL, sub: env.FIREBASE_CLIENT_EMAIL,
    aud: 'https://oauth2.googleapis.com/token',
    iat: now, exp: now + 3600,
    scope: escopo || 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit'
  });
  const pem = env.FIREBASE_PRIVATE_KEY.replace(/\\n/g,'\n');
  const raw = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|[\n\r]/g,'')), c=>c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', raw.buffer, { name:'RSASSA-PKCS1-v1_5', hash:'SHA-256' }, false, ['sign']);
  const signed = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(sig));
  const jwt = sig + '.' + btoa(String.fromCharCode(...new Uint8Array(signed))).replace(/\+/g,'-').replace(/\//g,'_').replace(/=/g,'');
  const tr = await (await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`
  })).json();
  if (!tr.access_token) throw new Error('Token falhou: ' + JSON.stringify(tr));
  return tr.access_token;
}

// ══════════════════════════════════════════════════════════════════
// Indique e Ganhe — recompensa só após pagamento confirmado
// ══════════════════════════════════════════════════════════════════
const BONUS_INDICACAO_DIAS = 30;
const FS = env => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents`;

// Busca UID pelo codigoIndicacao (campo no perfil do indicador).
// Usa runQuery do Firestore (service account tem acesso).
async function uidPorCodigoIndicacao(env, token, codigo) {
  try {
    const r = await fetch(
      `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`,
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: 'users' }],
            where: { fieldFilter: { field: { fieldPath: 'codigoIndicacao' }, op: 'EQUAL', value: { stringValue: codigo } } },
            limit: 1
          }
        })
      }
    );
    const rows = await r.json();
    const doc = Array.isArray(rows) ? rows[0]?.document : null;
    if (!doc) return null;
    return doc.name.split('/').pop();
  } catch(_) { return null; }
}

async function uidPorEmail(env, token, email) {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: [email] })
  });
  const d = await r.json();
  return d.users?.[0]?.localId || null;
}

// Indicação do comprador (indicadoUid == uid). Sem índice composto: filtra só por indicadoUid.
async function indicacaoDoIndicado(env, token, uid) {
  const r = await fetch(`${FS(env)}:runQuery`, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'indicacoes' }],
      where: { fieldFilter: { field: { fieldPath: 'indicadoUid' }, op: 'EQUAL', value: { stringValue: uid } } },
      limit: 1
    }})
  });
  const rows = await r.json();
  return Array.isArray(rows) ? (rows.find(x => x.document)?.document || null) : null;
}

// Soma (ou subtrai) dias em planoBonusExpira do indicador. Nunca abaixo de "agora".
async function ajustarBonusIndicador(env, token, indicadorUid, dias) {
  const g = await fetch(`${FS(env)}/users/${indicadorUid}`, { headers: { 'Authorization': 'Bearer ' + token } });
  if (!g.ok) throw new Error('indicador não encontrado');
  const u = await g.json();
  const agora = Date.now();
  const atual = Date.parse(u.fields?.planoBonusExpira?.stringValue || '') || 0;
  const base = Math.max(atual, agora);
  const novo = dias >= 0 ? base + dias * 864e5 : Math.max(agora, atual + dias * 864e5);
  const mask = ['planoBonus', 'planoBonusExpira'].map(f => `updateMask.fieldPaths=${f}`).join('&');
  const p = await fetch(`${FS(env)}/users/${indicadorUid}?${mask}`, {
    method: 'PATCH',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: {
      planoBonus: { stringValue: 'premium' },
      planoBonusExpira: { stringValue: new Date(novo).toISOString() }
    }})
  });
  if (!p.ok) throw new Error('falha ao gravar bônus do indicador: ' + p.status);
}

async function patchIndicacao(env, token, docName, campos) {
  const mask = Object.keys(campos).map(f => `updateMask.fieldPaths=${f}`).join('&');
  const r = await fetch(`https://firestore.googleapis.com/v1/${docName}?${mask}`, {
    method: 'PATCH',
    headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: campos })
  });
  if (!r.ok) throw new Error('falha ao atualizar indicação: ' + r.status);
}

async function recompensarIndicacao(env, emailComprador) {
  const token = await getToken(env);
  const uid = await uidPorEmail(env, token, emailComprador);
  if (!uid) return;
  const doc = await indicacaoDoIndicado(env, token, uid);
  if (!doc) return;
  const f = doc.fields || {};
  let indicadorUid = f.indicadorUid?.stringValue;
  // Se indicadorUid ficou vazio no cadastro (regras Firestore bloquearam a query no app),
  // tenta resolver agora via service account usando o codigoIndicador.
  if (!indicadorUid) {
    const codigoIndicador = f.codigoIndicador?.stringValue;
    if (codigoIndicador) indicadorUid = await uidPorCodigoIndicacao(env, token, codigoIndicador);
    if (indicadorUid) {
      await patchIndicacao(env, token, doc.name, { indicadorUid: { stringValue: indicadorUid } });
    }
  }
  // Já recompensada (ou revogada): não paga duas vezes (o Hotmart pode reenviar o evento).
  if (f.ativo?.booleanValue === true || f.revogada?.booleanValue === true || !indicadorUid) return;
  // Marca como ativa ANTES de creditar (evita crédito duplicado se a Hotmart reenviar o
  // evento); se o crédito falhar, desfaz a marca e devolve erro para a Hotmart reenviar.
  await patchIndicacao(env, token, doc.name, {
    ativo: { booleanValue: true },
    dataAtivacao: { stringValue: new Date().toISOString() },
    motivo: { stringValue: 'compra_confirmada' }
  });
  try {
    await ajustarBonusIndicador(env, token, indicadorUid, BONUS_INDICACAO_DIAS);
  } catch (e) {
    await patchIndicacao(env, token, doc.name, { ativo: { booleanValue: false } }).catch(() => {});
    throw e;
  }
}

async function revogarIndicacao(env, emailComprador) {
  const token = await getToken(env);
  const uid = await uidPorEmail(env, token, emailComprador);
  if (!uid) return;
  const doc = await indicacaoDoIndicado(env, token, uid);
  if (!doc) return;
  const f = doc.fields || {};
  const indicadorUid = f.indicadorUid?.stringValue;
  if (f.revogada?.booleanValue === true) return;
  // Só desfaz o que já foi pago; se ainda não tinha sido recompensada, só impede que seja.
  if (f.ativo?.booleanValue === true && indicadorUid) {
    await ajustarBonusIndicador(env, token, indicadorUid, -BONUS_INDICACAO_DIAS);
  }
  await patchIndicacao(env, token, doc.name, {
    revogada: { booleanValue: true },
    ativo: { booleanValue: false },
    dataRevogacao: { stringValue: new Date().toISOString() }
  });
}

// ── handleSetAdmin: seta custom claim admin:true via Firebase Auth REST API ─
// Uso único de setup. Protegido por env.ADMIN_SECRET.
// POST { secret: "...", email: "..." }
const CORS_OPEN = { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' };

async function handleSetAdmin(request, env) {
  if (!env.ADMIN_SECRET) {
    return new Response(JSON.stringify({ error: 'ADMIN_SECRET não configurado' }), {
      status: 500, headers: CORS_OPEN
    });
  }
  let body;
  try { body = await request.json(); } catch(_) {
    return new Response(JSON.stringify({ error: 'Body inválido' }), {
      status: 400, headers: CORS_OPEN
    });
  }
  if (body.secret !== env.ADMIN_SECRET) {
    return new Response(JSON.stringify({ error: 'Não autorizado' }), {
      status: 401, headers: CORS_OPEN
    });
  }
  if (!body.email) {
    return new Response(JSON.stringify({ error: 'email obrigatório' }), {
      status: 400, headers: CORS_OPEN
    });
  }
  try {
    const token = await getToken(env);
    // Buscar UID pelo email
    const r1 = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:lookup`,
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: [body.email] })
      }
    );
    const d1 = await r1.json();
    const uid = d1.users?.[0]?.localId;
    if (!uid) {
      return new Response(JSON.stringify({ error: 'Usuário não encontrado' }), {
        status: 404, headers: { 'Content-Type': 'application/json' }
      });
    }
    // Setar custom claim via accounts:update
    const r2 = await fetch(
      `https://identitytoolkit.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/accounts:update`,
      {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ localId: uid, customAttributes: JSON.stringify({ admin: true }) })
      }
    );
    const d2 = await r2.json();
    if (d2.error) {
      return new Response(JSON.stringify({ error: d2.error.message }), {
        status: 500, headers: CORS_OPEN
      });
    }
    return new Response(JSON.stringify({ ok: true, uid, email: body.email, claims: { admin: true } }), {
      status: 200, headers: CORS_OPEN
    });
  } catch(e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 500, headers: CORS_OPEN
    });
  }
}

// ══════════════════════════════════════════════════════════════════
// Lembretes automáticos (rodam todo dia às 9h de Brasília, pelo cron)
//  1) Pagamento: 3 dias antes da data de pagamento de cada pessoa
//     - acesso cortesia com taxa (admin_config/vitalicios: diaVencimento + valorPlano): 3 dias antes e no dia
//     - assinatura Hotmart: 3 dias antes de planoExpira (renovação)
//  2) "Não lançou": no dia do mês da adesão de cada pessoa, para quem não lançou nada nos últimos 30 dias
// Cada aviso vai uma vez só (marca em lembretes_enviados) e o resumo do dia fica em lembretes_log.
// Liga e desliga em admin_config/lembretes { ativo: true|false } (sem o documento, fica ligado).
// ══════════════════════════════════════════════════════════════════
const LEMB_APP_URL = 'https://appfinanvo.com.br/finapp.html';
const LEMB_PLANO = { gratuito: 'Grátis', pro: 'Básico', familia: 'Família', premium: 'Premium', empresarial: 'Empresarial' };
const LEMB_MSG_NAO_LANCOU = 'Olá, tudo bem? Ainda não vimos nenhum lançamento seu este mês. Tem alguma dúvida? É só abrir o Finanvô.';

function fsVal(v) {
  if (!v || typeof v !== 'object') return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsVal);
  if ('mapValue' in v) { const o = {}; for (const [k, x] of Object.entries(v.mapValue.fields || {})) o[k] = fsVal(x); return o; }
  return null;
}
function fsDoc(d) { const o = {}; for (const [k, v] of Object.entries(d.fields || {})) o[k] = fsVal(v); return o; }

// Data de hoje no horário de Brasília (UTC-3), como data "pura" em UTC
function hojeBrasilia(agoraMs) {
  const d = new Date((agoraMs || Date.now()) - 3 * 3600e3);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function dataBrasilia(iso) {
  const t = new Date(iso).getTime(); if (isNaN(t)) return null;
  return hojeBrasilia(t);
}
const iso10 = d => d.toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((b - a) / 864e5);
const ddmm = d => String(d.getUTCDate()).padStart(2, '0') + '/' + String(d.getUTCMonth() + 1).padStart(2, '0');
function ultimoDiaMes(d) { return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); }

async function lembListarUsuarios(env, token) {
  const campos = ['email', 'nome', 'plano', 'planoExpira', 'origemPlano', 'criado', 'familiaAtiva', 'valorPlano', 'fcmToken'];
  const mask = campos.map(c => 'mask.fieldPaths=' + c).join('&');
  const lista = []; let pageToken = '';
  for (let i = 0; i < 50; i++) {
    const r = await fetch(`${FS(env)}/users?pageSize=300&${mask}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error('Ler usuários falhou (HTTP ' + r.status + ')');
    const j = await r.json();
    (j.documents || []).forEach(d => lista.push(Object.assign({ id: d.name.split('/').pop(), _createTime: d.createTime }, fsDoc(d))));
    if (!j.nextPageToken) break; pageToken = j.nextPageToken;
  }
  return lista;
}
async function lembLerDoc(env, token, caminho) {
  const r = await fetch(`${FS(env)}/${caminho}`, { headers: { Authorization: 'Bearer ' + token } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('Ler ' + caminho + ' falhou (HTTP ' + r.status + ')');
  return fsDoc(await r.json());
}
// Algum lançamento com id (carimbo em ms) a partir de desdeMs?
async function lembTemLancamento(env, token, paiCaminho, desdeMs) {
  const parent = `projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/${paiCaminho}`;
  const r = await fetch(`${FS(env)}/${paiCaminho}:runQuery`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'lancamentos' }],
      where: { fieldFilter: { field: { fieldPath: '__name__' }, op: 'GREATER_THAN_OR_EQUAL', value: { referenceValue: `${parent}/lancamentos/${desdeMs}` } } },
      limit: 1
    } })
  });
  if (!r.ok) return null; // não deu para saber: não manda
  const j = await r.json();
  return Array.isArray(j) && j.some(x => x.document);
}
async function lembJaEnviado(env, token, id) {
  const r = await fetch(`${FS(env)}/lembretes_enviados/${encodeURIComponent(id)}`, { headers: { Authorization: 'Bearer ' + token } });
  return r.ok;
}
async function lembMarcar(env, token, id, campos) {
  const fields = {}; for (const [k, v] of Object.entries(campos)) fields[k] = { stringValue: String(v) };
  await fetch(`${FS(env)}/lembretes_enviados/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields })
  });
}
async function lembEnviarPush(env, tokenFcm, fcmToken, title, body) {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/messages:send`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + tokenFcm, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token: fcmToken, notification: { title, body },
      webpush: { notification: { icon: '/logo.svg' }, fcm_options: { link: LEMB_APP_URL } } } })
  });
  return r.ok;
}

// Monta a lista de avisos do dia. enviar=false só calcula (prévia do admin).
async function rodarLembretes(env, { enviar = false, agoraMs } = {}) {
  const token = await getToken(env);
  const cfg = await lembLerDoc(env, token, 'admin_config/lembretes').catch(() => null);
  const ativo = !(cfg && cfg.ativo === false);
  if (enviar && !ativo) return { ativo, avisos: [], enviados: 0 };

  const hoje = hojeBrasilia(agoraMs);
  const dia = hoje.getUTCDate(), ultimo = ultimoDiaMes(hoje);
  const mesKey = iso10(hoje).slice(0, 7);
  const desdeMs = hoje.getTime() + 3 * 3600e3 - 30 * 864e5;
  const usuarios = await lembListarUsuarios(env, token);
  const vitDoc = await lembLerDoc(env, token, 'admin_config/vitalicios').catch(() => null);
  const vits = (vitDoc && Array.isArray(vitDoc.lista)) ? vitDoc.lista : [];
  const famCache = {};

  const avisos = [];
  for (const u of usuarios) {
    if (!u.fcmToken) continue;
    const email = String(u.email || '').toLowerCase();
    const nome = String(u.nome || '').trim().split(/\s+/)[0];
    const ola = nome ? `Olá, ${nome}!` : 'Olá!';
    // 1) Pagamento
    const vit = vits.find(v => String(v && v.email || '').toLowerCase() === email);
    if (vit && Number(vit.diaVencimento) > 0 && Number(u.valorPlano) > 0) {
      const dv = Number(vit.diaVencimento);
      let venc = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), Math.min(dv, ultimo)));
      if (venc < hoje) { const p = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() + 1, 1)); venc = new Date(Date.UTC(p.getUTCFullYear(), p.getUTCMonth(), Math.min(dv, ultimoDiaMes(p)))); }
      const falta = diasEntre(hoje, venc);
      if (falta === 3 || falta === 0) {
        const valor = 'R$ ' + Number(u.valorPlano).toFixed(2).replace('.', ',');
        avisos.push({ uid: u.id, email, tipo: 'pagamento', chave: `${u.id}_pag_${iso10(venc)}_${falta}`, fcmToken: u.fcmToken,
          title: `💳 Finanvô: pagamento dia ${ddmm(venc)}`,
          body: falta === 0 ? `${ola} Hoje vence a taxa do seu plano ${LEMB_PLANO[vit.plano] || ''}: ${valor}.` : `${ola} Faltam 3 dias para vencer a taxa do seu plano ${LEMB_PLANO[vit.plano] || ''}: ${valor}, no dia ${ddmm(venc)}.` });
      }
    } else if (u.origemPlano === 'hotmart' && u.plano && u.plano !== 'gratuito' && u.planoExpira) {
      const exp = dataBrasilia(u.planoExpira);
      if (exp && diasEntre(hoje, exp) === 3) {
        avisos.push({ uid: u.id, email, tipo: 'pagamento', chave: `${u.id}_pag_${iso10(exp)}`, fcmToken: u.fcmToken,
          title: '💳 Finanvô: seu plano renova em 3 dias',
          body: `${ola} Seu plano ${LEMB_PLANO[u.plano] || u.plano} renova no dia ${ddmm(exp)}. Vale conferir se o cartão está em dia.` });
      }
    }
    // 2) Não lançou nada nos últimos 30 dias (no dia do mês da adesão)
    const baseIso = (u.origemPlano === 'hotmart' && u.planoExpira) ? u.planoExpira : (u.criado || u._createTime);
    const base = baseIso ? dataBrasilia(baseIso) : null;
    if (base && diasEntre(base, hoje) >= 7 && dia === Math.min(base.getUTCDate(), ultimo)) {
      const chave = `${u.id}_naolancou_${mesKey}`;
      let tem;
      if (u.familiaAtiva) {
        const cod = String(u.familiaAtiva);
        if (!(cod in famCache)) famCache[cod] = await lembTemLancamento(env, token, `familias/${cod}`, desdeMs);
        tem = famCache[cod];
      } else tem = await lembTemLancamento(env, token, `users/${u.id}`, desdeMs);
      if (tem === false) avisos.push({ uid: u.id, email, tipo: 'nao_lancou', chave, fcmToken: u.fcmToken, title: 'Finanvô', body: LEMB_MSG_NAO_LANCOU });
    }
  }

  let enviados = 0, jaTinham = 0, falhas = 0;
  if (enviar && avisos.length) {
    const tokenFcm = await getToken(env, 'https://www.googleapis.com/auth/firebase.messaging');
    for (const a of avisos) {
      if (await lembJaEnviado(env, token, a.chave)) { a.status = 'ja_enviado'; jaTinham++; continue; }
      const ok = await lembEnviarPush(env, tokenFcm, a.fcmToken, a.title, a.body);
      a.status = ok ? 'enviado' : 'falhou';
      if (ok) { enviados++; await lembMarcar(env, token, a.chave, { uid: a.uid, tipo: a.tipo, em: new Date().toISOString() }); } else falhas++;
    }
    const resumo = avisos.map(a => `${a.tipo}:${a.email}:${a.status}`).join('\n');
    await fetch(`${FS(env)}/lembretes_log/${iso10(hoje)}`, {
      method: 'PATCH', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { enviados: { integerValue: String(enviados) }, falhas: { integerValue: String(falhas) }, jaTinham: { integerValue: String(jaTinham) }, resumo: { stringValue: resumo }, em: { stringValue: new Date().toISOString() } } })
    }).catch(() => {});
  }
  return { ativo, hoje: iso10(hoje), avisos: avisos.map(({ fcmToken, ...a }) => a), enviados, falhas, jaTinham };
}

// Prévia para o admin: o que sai hoje (ou numa data), sem enviar nada
async function handleLembretesPrevia(request, env) {
  const cors = corsHeaders(request);
  let body = {}; try { body = await request.json(); } catch {}
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyCy4hUoPKlAuutoSZhliLetovHr9EK1JvA`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken: body.idToken || '' })
  });
  const d = await r.json().catch(() => ({}));
  let admin = false; try { admin = JSON.parse(d.users?.[0]?.customAttributes || '{}').admin === true; } catch {}
  if (!admin) return new Response(JSON.stringify({ erro: 'Só o administrador' }), { status: 403, headers: { ...cors, 'Content-Type': 'application/json' } });
  const agoraMs = body.data ? new Date(body.data + 'T12:00:00Z').getTime() : undefined;
  try {
    const res = await rodarLembretes(env, { enviar: false, agoraMs });
    return new Response(JSON.stringify(res), { headers: { ...cors, 'Content-Type': 'application/json' } });
  } catch (e) {
    return new Response(JSON.stringify({ erro: e.message }), { status: 500, headers: { ...cors, 'Content-Type': 'application/json' } });
  }
}
