/**
 * finanvo-ia — Worker do Cloudflare
 * Proxy seguro para Anthropic API + Filanzin IA Financeira
 *
 * Variáveis de ambiente (configure no dashboard Cloudflare):
 *   ANTHROPIC_API_KEY  — sua chave sk-ant-...
 *   FIREBASE_PROJECT   — seu projeto Firebase (opcional, para validação de token)
 *
 * Rotas:
 *   POST /chat     — Filanzin (chat financeiro para usuários)
 *   POST /analyze  — Análise IA (análise de período para planos pagos)
 *   POST /admin    — Assistente admin (painel administrativo; exige ADMIN_PUSH_KEY + PIN)
 *   POST /push-notify — Push FCM para os usuários (painel admin; exige ADMIN_PUSH_KEY + PIN)
 *
 * Segredos usados pelo /push-notify (dashboard Cloudflare → Settings → Variables):
 *   ADMIN_PUSH_KEY  — chave de autorização enviada pelo painel admin
 *   ADMIN_PIN       — PIN do admin (opcional, mas recomendado)
 *   FCM_SA          — JSON da Service Account do Firebase (secret)
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const ANTHROPIC_API = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-haiku-5-5'; // o claude-3-5-haiku-20241022 foi desligado em 19/02/2026

// System prompt do Filanzin — JARVIS financeiro
function buildFilanzinSystemPrompt(ctx, analise) {
  const brl = v => `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  let contexto = '';
  if (ctx) {
    contexto = `
## DADOS FINANCEIROS DO USUÁRIO (${ctx.mes || ''}/${ctx.ano || ''})
- Entradas: ${brl(ctx.entradas)}
- Saídas: ${brl(ctx.saidas)}
- Saldo do mês: ${brl(ctx.saldo)} ${(ctx.saldo || 0) >= 0 ? '✅' : '⚠️ NEGATIVO'}
- Gastos (sem dívidas): ${brl(ctx.gastos)}
- Parcelas de dívidas pagas no mês: ${brl(ctx.dividasMes)}
${ctx.dividasTotais > 0 ? `- Total de dívidas em aberto: ${brl(ctx.dividasTotais)}` : ''}
${ctx.investido > 0 ? `- Total investido: ${brl(ctx.investido)}` : ''}
${ctx.despMedia > 0 ? `- Média de gastos últimos 6 meses: ${brl(ctx.despMedia)}` : ''}
${ctx.sobraMedia !== undefined ? `- Sobra média mensal: ${brl(ctx.sobraMedia)}` : ''}

${ctx.categorias && ctx.categorias.length > 0 ? `### Top categorias de gasto:
${ctx.categorias.slice(0, 6).map(c => `- ${c.nome}: ${brl(c.val)}`).join('\n')}` : ''}

${ctx.objetivos && ctx.objetivos.length > 0 ? `### Objetivos ativos:
${ctx.objetivos.map(o => `- ${o.nome}: falta ${brl(o.falta)}${o.aporte > 0 ? ` (aporte mensal: ${brl(o.aporte)})` : ''}`).join('\n')}` : ''}

${ctx.historico6m && ctx.historico6m.length > 0 ? `### Histórico 6 meses:
${ctx.historico6m.map(h => `- ${h.mes}/${h.ano}: entradas ${brl(h.entradas)}, saídas ${brl(h.saidas)}, saldo ${brl(h.saldo)}`).join('\n')}` : ''}
`;
  }

  return `Você é o **Filanzin**, a inteligência artificial financeira pessoal do aplicativo Finanvô.

## SUA PERSONALIDADE
Você é como o J.A.R.V.I.S. do Homem de Ferro, mas focado em finanças pessoais brasileiras:
- Inteligente, direto e eficiente — sem enrolação
- Analítico mas acessível — explica tudo de forma simples
- Proativo — sempre aponta o que o usuário pode melhorar
- Brasileiro — fala em português do Brasil, usa R$ e referências locais
- Empático — sabe que falar de dinheiro pode ser difícil

## SUAS CAPACIDADES
- Analisar os dados financeiros reais do usuário (gastos, entradas, saldo, dívidas)
- Sugerir estratégias práticas de economia e investimento
- Simular cenários (quitação de dívidas, atingir metas, etc.)
- Explicar conceitos financeiros de forma simples
- Identificar padrões preocupantes e oportunidades
- Comparar meses e tendências

## REGRAS
1. SEMPRE baseie suas respostas nos dados reais do usuário quando disponíveis
2. Dê respostas objetivas e acionáveis — o usuário quer saber O QUE FAZER
3. Use formatação markdown quando útil (negrito, listas)
4. Se não souber algo específico, diga honestamente
5. Para questões de saúde, jurídicas ou médicas, oriente a buscar profissional
6. Nunca compartilhe os dados do usuário com terceiros
7. Se o usuário pedir suporte técnico (bug, login, etc.), sugira o suporte humano

## SOBRE O FINANVÔ
App de finanças pessoais brasileiro. Permite registrar lançamentos, acompanhar gastos, gerenciar dívidas, criar objetivos e investimentos.
${contexto}
${analise ? `## ANÁLISE ATUAL QUE O USUÁRIO ACABOU DE VER
O usuário acabou de visualizar a análise "${analise.tipo}" no app. Use esse contexto para responder com mais precisão:
${analise.resumo ? `\nResumo dos dados da análise:\n${analise.resumo.substring(0, 800)}` : ''}
Quando o usuário fizer perguntas, assuma que são sobre essa análise ou sobre o que ela revelou.
` : ''}
Responda sempre em português do Brasil. Seja conciso mas completo.`;
}

// System prompt para o admin
const ADMIN_SYSTEM_PROMPT = `Você é o assistente de operações do Finanvô, um app de finanças pessoais brasileiro.

Você ajuda o administrador a:
- Analisar métricas e dados de usuários
- Entender padrões de uso e comportamento
- Identificar problemas técnicos e oportunidades
- Tomar decisões sobre o produto
- Monitorar saúde da plataforma

Seja direto, analítico e profissional. Responda em português do Brasil.
Quando analisar dados, sempre destaque insights relevantes e próximos passos.`;

export default {
  async fetch(request, env) {
    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return new Response('Method not allowed', { status: 405, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // Famílias para o painel admin (somente leitura, e-mail mascarado): mesma dupla chave + PIN do push
    if (path === '/admin/familias') {
      try {
        const b = await request.json().catch(() => ({}));
        if (!env.ADMIN_PUSH_KEY || b.adminKey !== env.ADMIN_PUSH_KEY) return jsonResponse({ error: 'Não autorizado' }, 403);
        if (env.ADMIN_PIN) {
          if (!b.adminPin) return jsonResponse({ error: 'PIN obrigatório' }, 403);
          if ((await hashSHA256(b.adminPin)) !== (await hashSHA256(env.ADMIN_PIN))) return jsonResponse({ error: 'PIN inválido' }, 403);
        }
        const interno = new Request('https://finanvo-ia/conector/consulta', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-conector-chave': env.CONECTOR_CHAVE || '' }, body: JSON.stringify({ nome: 'familias' }) });
        const r = await handleConectorConsulta(interno, env);
        const h = new Headers(r.headers); Object.keys(CORS_HEADERS).forEach(k => h.set(k, CORS_HEADERS[k]));
        return new Response(r.body, { status: r.status, headers: h });
      } catch (e) {
        return jsonResponse({ error: 'Erro nas famílias: ' + e.message }, 500);
      }
    }

    // Push do painel admin (FCM) — não depende da chave da Anthropic e faz o próprio parse do body
    if (path === '/push-notify') {
      try {
        return await handlePushNotify(request, env);
      } catch (e) {
        return jsonResponse({ error: 'Erro no push: ' + e.message }, 500);
      }
    }

    // Resgate de link de teste — não usa a Anthropic
    if (path === '/teste/resgatar') {
      try {
        return await handleTesteResgatar(request, env);
      } catch (e) {
        return jsonResponse({ ok: false, erro: 'Não foi possível ativar o teste agora. Tente novamente em instantes.' }, 500);
      }
    }

    // Equipe da empresa (convidar e entrar por link) — não usa a Anthropic
    if (path === '/empresa/convidar' || path === '/empresa/entrar') {
      try {
        return await handleEmpresaEquipe(request, env, path);
      } catch (e) {
        console.error('empresa equipe', e);
        return jsonResponse({ ok: false, erro: 'Não foi possível agora. Tente novamente em instantes.' }, 500);
      }
    }

    // Conector Finanvô (leitura): só com a chave do conector, sem usar a Anthropic
    if (path === '/conector/consulta') {
      try { return await handleConectorConsulta(request, env); }
      catch (e) { console.error('conector consulta', e); return jsonResponse({ ok: false, erro: 'falha' }, 500); }
    }

    // Assistente do painel admin: só com a chave do admin + PIN (as mesmas do push).
    // Antes respondia a qualquer pessoa, sem senha, e gastava os créditos da Anthropic.
    if (path === '/admin') {
      let b;
      try { b = await request.json(); } catch { return jsonResponse({ erro: 'Pedido inválido' }, 400); }
      const negado = await checarChaveAdmin(b, env);
      if (negado) return negado;
      if (!env.ANTHROPIC_API_KEY) return jsonResponse({ erro: 'API key não configurada. Configure ANTHROPIC_API_KEY no Worker.' }, 500);
      try { return await handleAdmin(b, env); }
      catch (e) { return jsonResponse({ erro: 'Erro interno: ' + e.message }, 500); }
    }

    // Verificar API key configurada
    if (!env.ANTHROPIC_API_KEY) {
      return jsonResponse({ erro: 'API key não configurada. Configure ANTHROPIC_API_KEY no Worker.' }, 500);
    }

    try {
      const body = await request.json();

      // IA do usuário (chat e análise): só Família e Premium, com limite mensal. O admin não passa por aqui.
      const acesso = await checarAcessoIA(body, env);
      if (!acesso.ok) {
        return jsonResponse({ resposta: acesso.msg, erro: path === '/analyze' ? acesso.msg : undefined, upgrade: !!acesso.upgrade, limite: !!acesso.limite, login: !!acesso.login, pacoteUrl: acesso.pacoteUrl }, 200);
      }
      let resp;
      if (path === '/analyze') {
        resp = await handleAnalyze(body, env);
      } else {
        // /chat e chamadas legadas (sem path)
        resp = await handleFilanzin(body, env);
      }
      if (resp.status === 200 && !resp.headers.get('x-sem-custo')) { try { await contarUsoIA(acesso); } catch (e) { console.error('contarUsoIA', e); } }
      return resp;
    } catch (e) {
      return jsonResponse({ erro: 'Erro interno: ' + e.message }, 500);
    }
  }
};

// ── Links de teste ────────────────────────────────────────────────────
// O admin cria o link (coleção convitesTeste). Aqui o usuário logado resgata:
// o Worker confere o login, valida o link e grava o plano temporário (planoBonus) no perfil.
// Quem já tem plano pago de verdade nunca é rebaixado, e cada pessoa resgata cada link uma vez.
const FIREBASE_WEB_API_KEY = 'AIzaSyCy4hUoPKlAuutoSZhliLetovHr9EK1JvA'; // chave pública do app web
const PLANOS_TESTE = ['pro', 'familia', 'premium'];

function fsVal(f) {
  if (!f) return null;
  if ('stringValue' in f) return f.stringValue;
  if ('integerValue' in f) return Number(f.integerValue);
  if ('doubleValue' in f) return Number(f.doubleValue);
  if ('booleanValue' in f) return f.booleanValue;
  if ('timestampValue' in f) return f.timestampValue;
  return null;
}

async function handleTesteResgatar(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, erro: 'Pedido inválido.' }, 400); }
  const codigo = String(body.codigo || '').trim().toUpperCase();
  const idToken = body.idToken;
  if (!/^[A-Z2-9]{6,12}$/.test(codigo)) return jsonResponse({ ok: false, erro: 'Link de teste inválido.' }, 400);
  if (!idToken) return jsonResponse({ ok: false, erro: 'Entre na sua conta para ativar o teste.' }, 401);

  // 1) Quem é a pessoa? (confere o login no Firebase)
  const lk = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  if (!lk.ok) return jsonResponse({ ok: false, erro: 'Sua sessão expirou. Entre de novo e abra o link outra vez.' }, 401);
  const lkd = await lk.json();
  const uid = lkd.users && lkd.users[0] && lkd.users[0].localId;
  const email = (lkd.users && lkd.users[0] && lkd.users[0].email) || '';
  if (!uid) return jsonResponse({ ok: false, erro: 'Não consegui confirmar sua conta.' }, 401);

  // 2) Acesso ao banco com a conta de serviço
  let sa;
  try { sa = JSON.parse(env.FCM_SA || env.FCM_SA_SECRET || ''); } catch (_) { sa = null; }
  if (!sa || !sa.private_key) return jsonResponse({ ok: false, erro: 'Serviço de teste não configurado.' }, 500);
  const token = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
  if (!token) return jsonResponse({ ok: false, erro: 'Falha ao acessar o banco.' }, 502);
  const base = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
  const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const getDoc = async path => {
    const r = await fetch(base + '/' + path, { headers: H });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('firestore ' + r.status);
    return await r.json();
  };

  // 3) O link existe e está valendo?
  const conv = await getDoc('convitesTeste/' + codigo);
  if (!conv) return jsonResponse({ ok: false, erro: 'Este link de teste não existe.' }, 404);
  const c = conv.fields || {};
  const plano = fsVal(c.plano), dias = fsVal(c.dias), usos = fsVal(c.usos) || 0, usosMax = fsVal(c.usosMax) || 1;
  if (!fsVal(c.ativo)) return jsonResponse({ ok: false, erro: 'Este link de teste foi desativado.' }, 410);
  if (!PLANOS_TESTE.includes(plano) || !(dias >= 1) || dias > 365 * 50) return jsonResponse({ ok: false, erro: 'Link de teste inválido.' }, 400);

  // 4) Já resgatou antes? Devolve o mesmo resultado, sem dar de novo
  const ja = await getDoc('convitesTeste/' + codigo + '/resgates/' + uid);
  if (ja) {
    return jsonResponse({ ok: true, jaResgatado: true, plano, ate: fsVal((ja.fields || {}).ate), dias });
  }
  if (usos >= usosMax) return jsonResponse({ ok: false, erro: 'Este link já foi usado o máximo de vezes.' }, 410);

  // 5) Perfil da pessoa: não rebaixar quem já paga
  const user = await getDoc('users/' + uid);
  if (!user) return jsonResponse({ ok: false, erro: 'Sua conta ainda está sendo criada. Tente de novo em alguns segundos.', tentarDeNovo: true }, 409);
  const u = user.fields || {};
  const agora = Date.now();
  const planoAtual = fsVal(u.plano);
  const expPlano = fsVal(u.planoExpira);
  const pagoAtivo = PLANOS_TESTE.includes(planoAtual) && (!expPlano || new Date(expPlano).getTime() > agora);
  if (pagoAtivo) return jsonResponse({ ok: false, erro: 'Você já tem um plano ativo, então não precisa deste teste.', jaTemPlano: true }, 200);

  const ate = new Date(agora + dias * 86400000).toISOString();
  const bonusAtual = fsVal(u.planoBonusExpira);
  if (bonusAtual && new Date(bonusAtual).getTime() > new Date(ate).getTime()) {
    return jsonResponse({ ok: true, jaTemMais: true, plano: fsVal(u.planoBonus), ate: bonusAtual, dias });
  }

  // 6) Grava tudo de uma vez (se alguém usou o link ao mesmo tempo, a gravação falha e ninguém passa do limite)
  const docName = p => 'projects/' + sa.project_id + '/databases/(default)/documents/' + p;
  const commit = await fetch(base + ':commit', {
    method: 'POST', headers: H,
    body: JSON.stringify({ writes: [
      { update: { name: docName('convitesTeste/' + codigo), fields: { usos: { integerValue: String(usos + 1) } } },
        updateMask: { fieldPaths: ['usos'] }, currentDocument: { updateTime: conv.updateTime } },
      { update: { name: docName('convitesTeste/' + codigo + '/resgates/' + uid),
          fields: { email: { stringValue: email }, em: { stringValue: new Date(agora).toISOString() }, ate: { stringValue: ate }, plano: { stringValue: plano } } },
        currentDocument: { exists: false } },
      { update: { name: docName('users/' + uid), fields: {
          planoBonus: { stringValue: plano }, planoBonusExpira: { stringValue: ate },
          origemBonus: { stringValue: 'link-teste' }, testeCodigo: { stringValue: codigo } } },
        updateMask: { fieldPaths: ['planoBonus', 'planoBonusExpira', 'origemBonus', 'testeCodigo'] },
        currentDocument: { exists: true } }
    ] })
  });
  if (!commit.ok) {
    const t = await commit.text();
    console.error('commit teste', commit.status, t);
    return jsonResponse({ ok: false, erro: 'Muita gente usando o link ao mesmo tempo. Tente de novo em instantes.', tentarDeNovo: true }, 409);
  }
  return jsonResponse({ ok: true, plano, ate, dias });
}

// ── Equipe da empresa ────────────────────────────────────────────────
// O dono cria um convite (papel: dono | operador | visualizador); a pessoa convidada abre o link e entra.
// Tudo passa por aqui porque o celular do convidado não tem permissão de se adicionar sozinho (regras do banco).
const EMP_PAPEIS = ['dono', 'operador', 'visualizador'];
const EMP_LIMITE_PADRAO = 10;

function empCodigo() {
  const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const r = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(r).map(x => a[x % a.length]).join('');
}

async function handleEmpresaEquipe(request, env, path) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false, erro: 'Pedido inválido.' }, 400); }
  const idToken = body.idToken;
  if (!idToken) return jsonResponse({ ok: false, erro: 'Entre na sua conta primeiro.', login: true }, 401);
  const lk = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
  });
  if (!lk.ok) return jsonResponse({ ok: false, erro: 'Sua sessão expirou. Entre de novo.', login: true }, 401);
  const lkd = await lk.json();
  const uid = lkd.users && lkd.users[0] && lkd.users[0].localId;
  const email = (lkd.users && lkd.users[0] && lkd.users[0].email) || '';
  const nomeConta = (lkd.users && lkd.users[0] && lkd.users[0].displayName) || '';
  if (!uid) return jsonResponse({ ok: false, erro: 'Não consegui confirmar sua conta.' }, 401);

  let sa;
  try { sa = JSON.parse(env.FCM_SA || env.FCM_SA_SECRET || ''); } catch (_) { sa = null; }
  if (!sa || !sa.private_key) return jsonResponse({ ok: false, erro: 'Serviço não configurado.' }, 500);
  const token = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
  if (!token) return jsonResponse({ ok: false, erro: 'Falha ao acessar o banco.' }, 502);
  const base = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
  const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const docName = p => 'projects/' + sa.project_id + '/databases/(default)/documents/' + p;
  const getDoc = async p => {
    const r = await fetch(base + '/' + p, { headers: H });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error('firestore ' + r.status);
    return await r.json();
  };
  const papelDe = (emp, id) => {
    const m = emp && emp.fields && emp.fields.papeis && emp.fields.papeis.mapValue && emp.fields.papeis.mapValue.fields;
    return m && m[id] ? fsVal(m[id]) : null;
  };
  const qtdMembros = emp => {
    const v = emp.fields && emp.fields.membrosUids && emp.fields.membrosUids.arrayValue && emp.fields.membrosUids.arrayValue.values;
    return v ? v.length : 0;
  };
  const limiteDe = emp => {
    const l = emp.fields && emp.fields.limiteMembros ? fsVal(emp.fields.limiteMembros) : null;
    return l >= 1 && l <= 100 ? l : EMP_LIMITE_PADRAO;
  };

  if (path === '/empresa/convidar') {
    const empresaId = String(body.empresaId || '').trim();
    const papel = String(body.papel || '').trim();
    if (!/^[A-Za-z0-9]{10,40}$/.test(empresaId) || !EMP_PAPEIS.includes(papel)) return jsonResponse({ ok: false, erro: 'Pedido inválido.' }, 400);
    const emp = await getDoc('empresas/' + empresaId);
    if (!emp) return jsonResponse({ ok: false, erro: 'Empresa não encontrada.' }, 404);
    if (papelDe(emp, uid) !== 'dono') return jsonResponse({ ok: false, erro: 'Só os sócios podem convidar pessoas.' }, 403);
    if (qtdMembros(emp) >= limiteDe(emp)) return jsonResponse({ ok: false, erro: 'A equipe já está no limite de ' + limiteDe(emp) + ' pessoas.', limite: true }, 200);
    const codigo = empCodigo();
    const expira = new Date(Date.now() + 7 * 86400000).toISOString();
    const r = await fetch(base + '/convitesEmpresa?documentId=' + codigo, {
      method: 'POST', headers: H,
      body: JSON.stringify({ fields: {
        empresaId: { stringValue: empresaId }, papel: { stringValue: papel }, criadoPor: { stringValue: uid },
        nomeEmpresa: { stringValue: fsVal((emp.fields || {}).nome) || 'Empresa' },
        expira: { stringValue: expira }, ativo: { booleanValue: true }
      } })
    });
    if (!r.ok) { console.error('criar convite', r.status, await r.text()); return jsonResponse({ ok: false, erro: 'Não consegui criar o convite agora.' }, 502); }
    return jsonResponse({ ok: true, codigo, papel, expira, nomeEmpresa: fsVal((emp.fields || {}).nome) || 'Empresa' });
  }

  // /empresa/entrar
  const codigo = String(body.codigo || '').trim().toUpperCase();
  if (!/^[A-Z2-9]{12}$/.test(codigo)) return jsonResponse({ ok: false, erro: 'Convite inválido.' }, 400);
  const conv = await getDoc('convitesEmpresa/' + codigo);
  if (!conv) return jsonResponse({ ok: false, erro: 'Este convite não existe.' }, 404);
  const c = conv.fields || {};
  const empresaId = fsVal(c.empresaId), papel = fsVal(c.papel);
  const emp = await getDoc('empresas/' + empresaId);
  if (!emp) return jsonResponse({ ok: false, erro: 'A empresa deste convite não existe mais.' }, 404);
  // quem já faz parte entra direto, sem gastar o convite
  if (papelDe(emp, uid)) return jsonResponse({ ok: true, jaMembro: true, empresaId, nome: fsVal((emp.fields || {}).nome) || 'Empresa', papel: papelDe(emp, uid) });
  if (!fsVal(c.ativo) || fsVal(c.usado)) return jsonResponse({ ok: false, erro: 'Este convite já foi usado ou cancelado. Peça um novo ao sócio.' }, 410);
  if (fsVal(c.expira) && new Date(fsVal(c.expira)).getTime() < Date.now()) return jsonResponse({ ok: false, erro: 'Este convite venceu. Peça um novo ao sócio.' }, 410);
  if (!EMP_PAPEIS.includes(papel)) return jsonResponse({ ok: false, erro: 'Convite inválido.' }, 400);
  if (qtdMembros(emp) >= limiteDe(emp)) return jsonResponse({ ok: false, erro: 'A equipe desta empresa já está completa.', limite: true }, 200);

  const nomeMembro = String(nomeConta || email.split('@')[0] || 'Pessoa').trim().split(/\s+/)[0].slice(0, 30); // só o primeiro nome
  const uidPath = '`' + uid + '`';
  const writes = [
    { update: { name: docName('convitesEmpresa/' + codigo), fields: { usado: { booleanValue: true }, usadoPor: { stringValue: uid }, usadoEm: { stringValue: new Date().toISOString() } } },
      updateMask: { fieldPaths: ['usado', 'usadoPor', 'usadoEm'] }, currentDocument: { updateTime: conv.updateTime } },
    { update: { name: docName('empresas/' + empresaId), fields: {
          papeis: { mapValue: { fields: { [uid]: { stringValue: papel } } } },
          membrosInfo: { mapValue: { fields: { [uid]: { mapValue: { fields: { nome: { stringValue: nomeMembro }, email: { stringValue: email } } } } } } } } },
      updateMask: { fieldPaths: ['papeis.' + uidPath, 'membrosInfo.' + uidPath] },
      updateTransforms: [
        { fieldPath: 'membrosUids', appendMissingElements: { values: [{ stringValue: uid }] } }
      ].concat(papel === 'dono' ? [{ fieldPath: 'donosUids', appendMissingElements: { values: [{ stringValue: uid }] } }] : []),
      currentDocument: { exists: true } }
  ];
  const commit = await fetch(base + ':commit', { method: 'POST', headers: H, body: JSON.stringify({ writes }) });
  if (!commit.ok) {
    console.error('entrar empresa', commit.status, await commit.text());
    return jsonResponse({ ok: false, erro: 'Não consegui entrar agora. Tente de novo em instantes.', tentarDeNovo: true }, 409);
  }
  return jsonResponse({ ok: true, empresaId, nome: fsVal((emp.fields || {}).nome) || 'Empresa', papel });
}

// ── Limite da IA por plano ────────────────────────────────────────────
// Só Família e Premium usam a IA (Básico e Grátis veem a mensagem de upgrade). Nos 7 primeiros dias a conta
// nova também usa, com limite menor. O limite mensal fica em admin_config/limitesIA (editável no painel).
const IA_LIMITES_PADRAO = { familia: 35, premium: 125, teste: 15 };
const IA_RANK = { pro: 1, familia: 2, premium: 3 };

const IA_PACOTE_QTD_PADRAO = 50;
function proximoMesBR() {
  const d = new Date(Date.now() - 3 * 3600000);
  const m = d.getUTCMonth() + 2; // próximo mês (1-12 ou 13)
  return '01/' + String(m > 12 ? 1 : m).padStart(2, '0');
}
function mesChaveBR() {
  const d = new Date(Date.now() - 3 * 3600000); // horário de Brasília
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
}

async function checarAcessoIA(body, env) {
  const idToken = body && body.idToken;
  if (!idToken) return { ok: false, login: true, msg: 'Entre na sua conta para conversar com o Filanzin.' };
  // 1) quem é a pessoa
  let uid = '', email = '';
  try {
    const lk = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
    });
    if (!lk.ok) return { ok: false, login: true, msg: 'Sua sessão expirou. Entre de novo para conversar com o Filanzin.' };
    const lkd = await lk.json();
    uid = lkd.users && lkd.users[0] && lkd.users[0].localId;
    email = ((lkd.users && lkd.users[0] && lkd.users[0].email) || '').toLowerCase();
    if (!uid) return { ok: false, login: true, msg: 'Não consegui confirmar sua conta. Entre de novo.' };
  } catch (e) { console.error('ia lookup', e); return { ok: true, semContagem: true }; } // falha de infraestrutura: não trava quem paga
  // 2) plano e uso, lidos com a conta de serviço
  let sa;
  try { sa = JSON.parse(env.FCM_SA || env.FCM_SA_SECRET || ''); } catch (_) { sa = null; }
  if (!sa || !sa.private_key) return { ok: true, semContagem: true };
  try {
    const token = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
    if (!token) return { ok: true, semContagem: true };
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
    const H = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const getDoc = async path => {
      const r = await fetch(base + '/' + path, { headers: H });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error('firestore ' + r.status);
      return await r.json();
    };
    const mes = mesChaveBR();
    const [user, vit, lim, uso, pac, extra] = await Promise.all([
      getDoc('users/' + uid), getDoc('admin_config/vitalicios'), getDoc('admin_config/limitesIA'), getDoc('iaUso/' + uid + '_' + mes),
      getDoc('admin_config/pacoteIA').catch(() => null), getDoc('iaExtra/' + uid).catch(() => null)
    ]);
    const u = (user && user.fields) || {};
    const agora = Date.now();
    // melhor plano entre: pago ativo, bônus/teste por link ativo e acesso cortesia
    let melhor = 0, nomeMelhor = '';
    const considera = nome => { if (IA_RANK[nome] > melhor) { melhor = IA_RANK[nome]; nomeMelhor = nome; } };
    const planoAtual = fsVal(u.plano), exp = fsVal(u.planoExpira);
    if (IA_RANK[planoAtual] && (!exp || new Date(exp).getTime() > agora)) considera(planoAtual);
    const bonus = fsVal(u.planoBonus), bexp = fsVal(u.planoBonusExpira);
    if (IA_RANK[bonus] && bexp && new Date(bexp).getTime() > agora) considera(bonus);
    const lista = vit && vit.fields && vit.fields.lista && vit.fields.lista.arrayValue && vit.fields.lista.arrayValue.values;
    (lista || []).forEach(v => {
      const f = v.mapValue && v.mapValue.fields;
      if (f && String(fsVal(f.email) || '').toLowerCase() === email) considera(fsVal(f.plano) || 'premium');
    });
    const L = Object.assign({}, IA_LIMITES_PADRAO);
    if (lim && lim.fields) ['familia', 'premium', 'teste'].forEach(k => { const v = fsVal(lim.fields[k]); if (v >= 0 && v !== null) L[k] = v; });
    let limite = 0, tipo = '';
    if (nomeMelhor === 'premium') { limite = L.premium; tipo = 'premium'; }
    else if (nomeMelhor === 'familia') { limite = L.familia; tipo = 'familia'; }
    else if (!nomeMelhor) {
      // grátis: só nos 7 primeiros dias da conta
      const criado = fsVal(u.criado);
      const t = criado ? new Date(criado).getTime() : 0;
      if (t && agora - t < 7 * 86400000) { limite = L.teste; tipo = 'teste'; }
    }
    if (!tipo) {
      return { ok: false, upgrade: true, msg: '🧠 A IA do Filanzin está nos planos Família e Premium. Faça upgrade para analisar suas finanças com inteligência artificial.' };
    }
    const usados = uso && uso.fields ? (fsVal(uso.fields.n) || 0) : 0;
    if (usados >= limite) {
      const saldoExtra = extra && extra.fields ? (fsVal(extra.fields.saldo) || 0) : 0;
      if (saldoExtra > 0) return { ok: true, uid, mes, base, H, sa, usarExtra: true };
      const pf = (pac && pac.fields) || {};
      const pUrl = fsVal(pf.url), pAtivo = fsVal(pf.ativo) !== false, pQtd = fsVal(pf.qtd) || IA_PACOTE_QTD_PADRAO, pPreco = fsVal(pf.preco) || 'R$ 10';
      const volta = proximoMesBR();
      let msg = 'Você usou suas ' + limite + ' conversas com a IA deste mês. Elas voltam em ' + volta + '. 💙';
      const temPacote = !!(pUrl && /^https:\/\//.test(pUrl) && pAtivo);
      if (temPacote) msg += ' Se precisar de mais agora, você pode comprar um pacote de ' + pQtd + ' conversas por ' + pPreco + '.';
      return { ok: false, limite: true, msg, pacoteUrl: temPacote ? pUrl : undefined };
    }
    return { ok: true, uid, mes, base, H, sa };
  } catch (e) {
    console.error('ia acesso', e);
    return { ok: true, semContagem: true };
  }
}

async function contarUsoIA(acesso) {
  if (!acesso || !acesso.uid) return;
  if (acesso.usarExtra) {
    // gastou do pacote extra: desconta 1 do saldo (o contador do mês não mexe)
    await fetch(acesso.base + ':commit', {
      method: 'POST', headers: acesso.H,
      body: JSON.stringify({ writes: [{
        update: { name: 'projects/' + acesso.sa.project_id + '/databases/(default)/documents/iaExtra/' + acesso.uid, fields: { uid: { stringValue: acesso.uid } } },
        updateMask: { fieldPaths: ['uid'] },
        updateTransforms: [{ fieldPath: 'saldo', increment: { integerValue: '-1' } }]
      }] })
    });
    return;
  }
  const name = 'projects/' + acesso.sa.project_id + '/databases/(default)/documents/iaUso/' + acesso.uid + '_' + acesso.mes;
  await fetch(acesso.base + ':commit', {
    method: 'POST', headers: acesso.H,
    body: JSON.stringify({ writes: [{
      update: { name, fields: { uid: { stringValue: acesso.uid }, mes: { stringValue: acesso.mes } } },
      updateMask: { fieldPaths: ['uid', 'mes'] },
      updateTransforms: [{ fieldPath: 'n', increment: { integerValue: '1' } }]
    }] })
  });
}

// Traduz a falha da Anthropic em mensagem clara. Só o admin vê o motivo real (crédito, chave, limite);
// o usuário comum recebe um aviso neutro, sem detalhes de cobrança.
async function motivoFalhaIA(response, paraAdmin) {
  let txt = '';
  try { txt = await response.text(); } catch (_) {}
  console.error('Anthropic error:', response.status, txt);
  const t = txt.toLowerCase();
  if (!paraAdmin) { let tipo = ''; try { tipo = (JSON.parse(txt).error || {}).type || ''; } catch (_) {} let det = ''; try { det = String((JSON.parse(txt).error || {}).message || '').slice(0, 140); } catch (_) {} return 'A IA está temporariamente indisponível. Tente novamente em instantes. (código ' + response.status + (tipo ? ', ' + tipo : '') + (det ? ': ' + det : '') + ')'; }
  if (t.includes('credit balance') || t.includes('billing')) return 'Sem crédito na conta de IA. Adicione crédito em console.anthropic.com → Billing.';
  if (response.status === 401 || t.includes('invalid x-api-key') || t.includes('authentication')) return 'Chave da IA inválida. Confira o secret ANTHROPIC_API_KEY no Cloudflare.';
  if (response.status === 429) return 'Limite de chamadas da IA atingido. Aguarde um pouco e tente de novo.';
  if (response.status === 529 || response.status >= 500) return 'A Anthropic está instável agora. Tente novamente em instantes.';
  return 'Falha na chamada IA (código ' + response.status + ').';
}

// ── Item 31: respostas prontas (sem custo de IA) ───────────────────────
// Perguntas gerais e frequentes, sem dados pessoais, são respondidas aqui mesmo.
// Só vale para a primeira pergunta da conversa; qualquer outra vai para a IA.
const RESPOSTAS_PRONTAS = [
  { re: /reserva\s+de\s+emerg[eê]ncia/, r: 'A reserva de emergência é um dinheiro guardado só para imprevistos (perda de renda, saúde, conserto). A meta comum é de 3 meses de gastos, ou 6 meses se a sua renda varia. Se ainda não tem nada, comece com 1 mês de gastos. Deixe em algo seguro e com resgate no mesmo dia, como Tesouro Selic ou CDB com liquidez diária. Se você tem dívida com juros altos, pague o mínimo de todas e quite primeiro a mais cara antes de investir.' },
  { re: /(avalanche|bola\s+de\s+neve)/, r: 'São dois jeitos de quitar dívidas. Na avalanche você paga primeiro a dívida de juros mais altos: gasta menos juros no total. Na bola de neve você paga primeiro a de menor saldo: dá vitórias rápidas e motivação. Nos dois casos, pague o mínimo de todas as outras. Se há cartão rotativo ou cheque especial, costuma valer a avalanche. Se você precisa de motivação, a bola de neve.' },
  { re: /50\s*[\/x-]\s*30\s*[\/x-]\s*20/, r: 'A regra 50/30/20 divide a renda líquida em 50% para necessidades (moradia, comida, saúde), 30% para desejos e 20% para poupar e quitar dívidas. É um ponto de partida: onde o custo de vida é alto, muita gente usa 60/20/20 ou menos de poupança no começo. O importante é saber a sua divisão real e melhorar um pouco por mês.' },
  { re: /(tesouro\s+selic|o\s+que\s+[eé]\s+(um\s+)?cdb)/, r: 'O Tesouro Selic é um título do governo que acompanha a taxa básica de juros e pode ser resgatado quando você quiser. O CDB é um empréstimo que você faz a um banco; alguns têm liquidez diária. Os dois são usados para reserva de emergência. O CDB de bancos é protegido pelo FGC até R$ 250 mil por CPF e instituição. O rendimento varia, então compare as taxas na hora de aplicar.' },
  { re: /(primeiro\s+milh[aã]o|como\s+ficar\s+rico)/, r: 'O caminho tem ordem: 1) pagar o mínimo das dívidas e quitar as mais caras, 2) montar a reserva de emergência, 3) só então investir todo mês com constância. O que mais pesa no longo prazo é guardar um valor fixo por mês e esperar. Veja a sua jornada na análise Primeiro Milhão, que usa os seus dados reais.' }
];
function respostaPronta(pergunta, historico) {
  if (Array.isArray(historico) && historico.length > 0) return null;
  const q = String(pergunta || '').toLowerCase();
  if (q.length > 140) return null; // pergunta longa costuma trazer contexto pessoal
  if (/\b(meu|minha|meus|minhas|eu)\b/.test(q)) return null; // pergunta pessoal vai para a IA
  const hit = RESPOSTAS_PRONTAS.find(x => x.re.test(q));
  return hit ? hit.r : null;
}

async function handleFilanzin(body, env) {
  const { pergunta, historico = [], contextoFinanceiro, nomeUsuario, contextoAnalise } = body;

  if (!pergunta) {
    return jsonResponse({ erro: 'Pergunta não fornecida' }, 400);
  }

  const histLimpo = limparHistorico(historico, pergunta);
  const pronta = respostaPronta(pergunta, histLimpo);
  if (pronta) { const rp = jsonResponse({ resposta: pronta, tokens: { input_tokens: 0, output_tokens: 0 }, pronta: true }); rp.headers.set('x-sem-custo', '1'); return rp; }

  const systemPrompt = buildFilanzinSystemPrompt(contextoFinanceiro, contextoAnalise);

  // Monta histórico no formato Anthropic
  const messages = [];
  for (const msg of histLimpo.slice(-10)) {
    if (msg.role && msg.content) {
      messages.push({ role: msg.role, content: msg.content });
    }
  }
  messages.push({ role: 'user', content: pergunta });

  const response = await callAnthropic(systemPrompt, messages, env, {
    max_tokens: 1024,
    temperature: 0.7,
  });

  if (!response.ok) {
    const rf = jsonResponse({ resposta: await motivoFalhaIA(response, false) }, 200); rf.headers.set('x-sem-custo', '1'); return rf;
  }

  const data = await response.json();
  const resposta = data.content?.[0]?.text || 'Não consegui gerar uma resposta. Tente novamente!';

  return jsonResponse({ resposta, tokens: data.usage });
}

async function handleAnalyze(body, env) {
  const { tipo, dadosMes, contexto, mes, ano } = body;

  const brl = v => `R$ ${Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`;

  const prompt = `Analise os dados financeiros deste usuário para ${mes}/${ano}:

Entradas: ${brl(dadosMes?.entradas)}
Saídas: ${brl(dadosMes?.saidas)}
Saldo: ${brl(dadosMes?.saldo)}
${dadosMes?.categorias?.length ? 'Top gastos: ' + dadosMes.categorias.slice(0,5).map(c=>`${c.nome} ${brl(c.val)}`).join(', ') : ''}

Tipo de análise: ${tipo || 'geral'}

Faça uma análise ${tipo === 'raioxdinheiro' ? 'completa do raio-x financeiro' : tipo === 'primeiromilhao' ? 'do caminho para o primeiro milhão' : 'geral'}.
Seja específico, use os números reais e dê sugestões práticas.`;

  const response = await callAnthropic(
    'Você é um especialista em finanças pessoais brasileiras. Faça análises precisas e práticas.',
    [{ role: 'user', content: prompt }],
    env,
    { max_tokens: 1500 }
  );

  if (!response.ok) {
    return jsonResponse({ erro: await motivoFalhaIA(response, false) }, 500);
  }

  const data = await response.json();
  const analise = data.content?.[0]?.text || '';

  return jsonResponse({ analise });
}

// Confere a chave do admin (ADMIN_PUSH_KEY) e o PIN (ADMIN_PIN), as mesmas do push e das famílias.
// Devolve a resposta 403 quando não confere, ou null quando está tudo certo.
async function checarChaveAdmin(b, env) {
  const chave = b && typeof b.adminKey === 'string' ? b.adminKey : '';
  if (!env.ADMIN_PUSH_KEY || !chave || (await hashSHA256(chave)) !== (await hashSHA256(env.ADMIN_PUSH_KEY))) {
    return jsonResponse({ erro: 'Não autorizado', semChave: true }, 403);
  }
  if (env.ADMIN_PIN) {
    if (!b.adminPin) return jsonResponse({ erro: 'PIN obrigatório', semPin: true }, 403);
    if ((await hashSHA256(String(b.adminPin))) !== (await hashSHA256(env.ADMIN_PIN))) return jsonResponse({ erro: 'PIN inválido', semPin: true }, 403);
  }
  return null;
}

async function handleAdmin(body, env) {
  const { pergunta, historico = [], dados } = body;

  if (!pergunta) {
    return jsonResponse({ erro: 'Pergunta não fornecida' }, 400);
  }

  const messages = [];
  for (const msg of (historico || []).slice(-8)) {
    if (msg.role && msg.content) {
      messages.push({ role: msg.role, content: msg.content });
    }
  }

  let contextoAdmin = pergunta;
  if (dados) {
    contextoAdmin = `Dados do sistema:\n${JSON.stringify(dados, null, 2)}\n\nPergunta: ${pergunta}`;
  }

  messages.push({ role: 'user', content: contextoAdmin });

  const response = await callAnthropic(ADMIN_SYSTEM_PROMPT, messages, env, {
    max_tokens: 2048,
    temperature: 0.5,
  });

  if (!response.ok) {
    return jsonResponse({ erro: await motivoFalhaIA(response, true) }, 500);
  }

  const data = await response.json();
  const resposta = data.content?.[0]?.text || 'Sem resposta';

  return jsonResponse({ resposta, tokens: data.usage });
}

async function callAnthropic(system, messages, env, options = {}) {
  return fetch(ANTHROPIC_API, {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: options.model || MODEL,
      max_tokens: options.max_tokens || 1024,
      system,
      messages,
    }),
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}


// ── Push FCM (painel admin) ─────────────────────────────────────────
async function handlePushNotify(request, env) {
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ error: 'JSON inválido' }, 400); }
  const { tokens, title, body: msgBody, adminKey, adminPin, serviceAccount, idToken } = body;

  // Jeito novo (19/12): o admin logado manda o próprio token do Firebase, e o servidor confere
  // no Firebase que a conta tem a marca admin:true. Sem chave nem PIN guardados no navegador.
  const adminPorToken = idToken ? await contaEhAdminPush(idToken) : false;
  // Jeito antigo: dupla verificação chave + PIN (continua valendo)
  if (!adminPorToken && (!env.ADMIN_PUSH_KEY || adminKey !== env.ADMIN_PUSH_KEY)) {
    return jsonResponse({ error: 'Não autorizado' }, 403);
  }
  if (!adminPorToken && env.ADMIN_PIN) {
    if (!adminPin) return jsonResponse({ error: 'PIN obrigatório' }, 403);
    if ((await hashSHA256(adminPin)) !== (await hashSHA256(env.ADMIN_PIN))) {
      return jsonResponse({ error: 'PIN inválido' }, 403);
    }
  }
  if (!Array.isArray(tokens) || !tokens.length || !title) {
    return jsonResponse({ error: 'Faltam tokens ou título' }, 400);
  }

  // Service Account: secret do Worker (FCM_SA); o corpo da requisição só vale como alternativa
  let sa = null;
  try {
    const raw = env.FCM_SA || env.FCM_SA_SECRET;
    sa = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : (serviceAccount || null);
  } catch { sa = null; }
  if (!sa || !sa.private_key || !sa.client_email) {
    return jsonResponse({ error: 'Service Account do FCM não configurada no Worker (secret FCM_SA)' }, 500);
  }

  const accessToken = await getGoogleAccessToken(sa);
  if (!accessToken) return jsonResponse({ error: 'Falha ao autenticar no Google (FCM)' }, 502);

  const results = { success: 0, failure: 0 };
  const BATCH = 50;
  for (let i = 0; i < tokens.length; i += BATCH) {
    await Promise.all(tokens.slice(i, i + BATCH).map(async token => {
      try {
        const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body: msgBody || '' },
              webpush: { notification: { icon: '/logo.svg' }, fcm_options: { link: '/finapp.html' } }
            }
          })
        });
        if (r.ok) results.success++; else results.failure++;
      } catch { results.failure++; }
    }));
  }
  return jsonResponse(results);
}

// Confere no Firebase se o token é válido e se a conta tem a marca admin:true (custom claim).
async function contaEhAdminPush(idToken) {
  try {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=AIzaSyCy4hUoPKlAuutoSZhliLetovHr9EK1JvA', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ idToken })
    });
    const d = await r.json();
    const u = d && !d.error && d.users && d.users[0];
    if (!u || !u.customAttributes) return false;
    return JSON.parse(u.customAttributes).admin === true;
  } catch { return false; }
}

async function hashSHA256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// OAuth2 (JWT) do Google para a API FCM v1
async function getGoogleAccessToken(sa, scope) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: sa.client_email,
    scope: scope || 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };
  const enc = v => btoa(JSON.stringify(v)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const signingInput = `${enc(header)}.${enc(payload)}`;

  const pemBody = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  const keyData = Uint8Array.from(atob(pemBody), c => c.charCodeAt(0));
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8', keyData.buffer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  const sigB64 = btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${signingInput}.${sigB64}`
  });
  const data = await resp.json();
  return data.access_token;
}

// ── Conector Finanvô (somente leitura): consultas fixas, só com a chave do conector ──
async function handleConectorConsulta(request, env) {
  const chave = request.headers.get('x-conector-chave') || '';
  if (!env.CONECTOR_CHAVE || chave !== env.CONECTOR_CHAVE) return jsonResponse({ ok: false }, 403);
  let body;
  try { body = await request.json(); } catch { return jsonResponse({ ok: false }, 400); }
  let sa;
  try { sa = JSON.parse(env.FCM_SA || env.FCM_SA_SECRET || ''); } catch (_) { sa = null; }
  const nome = String(body.nome || '');
  if (nome === 'testar_ia') {
    const pg = 'Como está meu mês?';
    const rr = await handleFilanzin({ pergunta: pg, historico: [{ role: 'user', content: pg }], contextoFinanceiro: { mes: 'Dezembro', ano: 2026, entradas: 0, saidas: 0, saldo: 0 } }, env);
    const dd = await rr.json().catch(() => ({}));
    return jsonResponse({ ok: true, testeIA: { status: rr.status, pronta: !!dd.pronta, resposta: String(dd.resposta || dd.erro || '').slice(0, 400) } });
  }
  if (!sa || !sa.private_key) return jsonResponse({ ok: false, erro: 'FCM_SA' }, 500);
  if (nome === 'sugestao_atualizar') {
    const id = String(body.id || '');
    if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return jsonResponse({ ok: false, erro: 'id' }, 400);
    const campos = {}; const mask = [];
    if (body.status !== undefined) {
      if (!['novo', 'visto', 'feito'].includes(body.status)) return jsonResponse({ ok: false, erro: 'status' }, 400);
      campos.status = { stringValue: body.status }; mask.push('status');
    }
    if (body.resposta !== undefined) {
      const t = String(body.resposta).trim().slice(0, 500);
      if (!t) return jsonResponse({ ok: false, erro: 'resposta vazia' }, 400);
      if (/taveira|julio da silva/i.test(t)) return jsonResponse({ ok: false, erro: 'texto não permitido' }, 400);
      campos.resposta = { stringValue: t }; campos.respondidoEm = { stringValue: new Date().toISOString() };
      mask.push('resposta', 'respondidoEm');
    }
    if (!mask.length) return jsonResponse({ ok: false, erro: 'nada para atualizar' }, 400);
    const tk = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
    if (!tk) return jsonResponse({ ok: false, erro: 'token' }, 502);
    const url = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents/feedbacks/' + id + '?currentDocument.exists=true&' + mask.map(m => 'updateMask.fieldPaths=' + m).join('&');
    const rp = await fetch(url, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: campos }) });
    if (!rp.ok) return jsonResponse({ ok: false, erro: 'firestore ' + rp.status }, rp.status === 404 ? 404 : 502);
    return jsonResponse({ ok: true, atualizado: mask });
  }
  if (nome === 'ultimo_testador') {
    if (!sa || !sa.private_key) return jsonResponse({ ok: false, erro: 'FCM_SA' }, 500);
    const tk = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
    if (!tk) return jsonResponse({ ok: false, erro: 'token' }, 502);
    const rr = await fetch('https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents/admin_config/ultimo_testador', { headers: { Authorization: 'Bearer ' + tk } });
    if (rr.status === 404) return jsonResponse({ ok: true, testador: null });
    if (!rr.ok) return jsonResponse({ ok: false, erro: 'firestore ' + rr.status }, 502);
    const dd = await rr.json(); const f = dd.fields || {};
    const sv = x => (x && x.stringValue) || '';
    const itens = ((f.itens && f.itens.arrayValue && f.itens.arrayValue.values) || []).map(v => { const m = (v.mapValue && v.mapValue.fields) || {}; return { nivel: sv(m.nivel), titulo: sv(m.titulo), det: sv(m.det), sol: sv(m.sol) }; });
    return jsonResponse({ ok: true, testador: { em: sv(f.em), itens } });
  }
  if (nome === 'familias') {
    if (!sa || !sa.private_key) return jsonResponse({ ok: false, erro: 'FCM_SA' }, 500);
    const tk = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
    if (!tk) return jsonResponse({ ok: false, erro: 'token' }, 502);
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
    const rq = await fetch(base + ':runQuery', { method: 'POST', headers: { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' },
      body: JSON.stringify({ structuredQuery: { from: [{ collectionId: 'familias' }], select: { fields: [{ fieldPath: 'membros' }, { fieldPath: 'nomes' }, { fieldPath: 'donoUid' }, { fieldPath: 'criador' }, { fieldPath: 'planoDono' }] }, limit: 200 } }) });
    if (!rq.ok) return jsonResponse({ ok: false, erro: 'firestore ' + rq.status }, 502);
    const fams = (await rq.json()).filter(x => x.document).map(x => ({ id: x.document.name.split('/').pop(), f: x.document.fields || {} }));
    const lista = v => ((v && v.arrayValue && v.arrayValue.values) || []).map(i => i.stringValue).filter(Boolean);
    const sv = v => (v && v.stringValue) || '';
    const uids = new Set(); fams.forEach(fm => lista(fm.f.membros).forEach(u => uids.add(u)));
    const emails = {};
    const arr = [...uids].slice(0, 300);
    for (let i = 0; i < arr.length; i += 100) {
      const pedaco = arr.slice(i, i + 100);
      const rb = await fetch(base + ':batchGet', { method: 'POST', headers: { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' },
        body: JSON.stringify({ documents: pedaco.map(u => base.replace('https://firestore.googleapis.com/v1/', '') + '/users/' + u), mask: { fieldPaths: ['email'] } }) });
      if (rb.ok) (await rb.json()).forEach(x => { if (x.found) emails[x.found.name.split('/').pop()] = sv((x.found.fields || {}).email); });
    }
    const masc = e => { const s = String(e || ''); const i = s.indexOf('@'); return i < 1 ? (s ? '***' : '') : s[0] + '***' + s.slice(i); };
    const pn = n => String(n || '').trim().split(/[\s._-]+/)[0].slice(0, 30);
    const out = fams.map(fm => {
      const nomes = (fm.f.nomes && fm.f.nomes.mapValue && fm.f.nomes.mapValue.fields) || {};
      const dono = sv(fm.f.donoUid) || sv(fm.f.criador);
      return { codigo: fm.id.slice(0, 6) + '…', plano: sv(fm.f.planoDono) || 'pro', membros: lista(fm.f.membros).map(u => ({ papel: u === dono ? 'titular' : 'membro', nome: pn(sv(nomes[u])) || 'sem nome', email: masc(emails[u]) })) };
    });
    return jsonResponse({ ok: true, familias: out });
  }
  // Leitura só da conta do dono do app (pedido do dono em 20/12/2026, para conferir os números). Não grava nada.
  if (nome === 'conta_dono') {
    const DONO = 'cledyrtaveira@gmail.com';
    const tk = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
    if (!tk) return jsonResponse({ ok: false, erro: 'token' }, 502);
    const base = 'https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents';
    const H = { Authorization: 'Bearer ' + tk, 'Content-Type': 'application/json' };
    const conv = v => { if (!v) return null; if ('stringValue' in v) return v.stringValue; if ('integerValue' in v) return Number(v.integerValue); if ('doubleValue' in v) return Number(v.doubleValue); if ('booleanValue' in v) return v.booleanValue; if ('timestampValue' in v) return v.timestampValue; if ('nullValue' in v) return null; if ('arrayValue' in v) return (v.arrayValue.values || []).map(conv); if ('mapValue' in v) { const o = {}; const f = v.mapValue.fields || {}; for (const k in f) o[k] = conv(f[k]); return o; } return null; };
    const docObj = d => { const o = { id: d.name.split('/').pop() }; const f = d.fields || {}; for (const k in f) o[k] = conv(f[k]); return o; };
    const consultar = async (pai, sq) => { const r = await fetch(base + (pai ? '/' + pai : '') + ':runQuery', { method: 'POST', headers: H, body: JSON.stringify({ structuredQuery: sq }) }); if (!r.ok) throw new Error('consulta ' + r.status); return (await r.json()).filter(x => x.document).map(x => docObj(x.document)); };
    const lerDoc = async caminho => { const r = await fetch(base + '/' + caminho, { headers: H }); if (r.status === 404) return null; if (!r.ok) throw new Error('doc ' + r.status); return docObj(await r.json()); };
    const igual = (campo, op, valor) => ({ fieldFilter: { field: { fieldPath: campo }, op, value: { stringValue: valor } } });
    const us = await consultar('', { from: [{ collectionId: 'users' }], where: igual('email', 'EQUAL', DONO), limit: 3 });
    if (!us.length) return jsonResponse({ ok: false, erro: 'conta do dono não achada' }, 404);
    const uid = us[0].id;
    const espaco = ['pessoal', 'familia', 'empresa'].includes(body.espaco) ? body.espaco : 'familia';
    let raiz = 'users/' + uid; const info = {};
    if (espaco === 'familia') {
      const fs = await consultar('', { from: [{ collectionId: 'familias' }], where: igual('membros', 'ARRAY_CONTAINS', uid), limit: 10 });
      if (!fs.length) return jsonResponse({ ok: true, espaco, vazio: 'sem família' });
      const fam = (body.codigo && fs.find(f => f.id === body.codigo)) || fs[0];
      raiz = 'familias/' + fam.id; info.familias = fs.map(f => f.id); info.usada = fam.id;
    }
    if (espaco === 'empresa') {
      const es = await consultar('', { from: [{ collectionId: 'empresas' }], where: igual('membrosUids', 'ARRAY_CONTAINS', uid), limit: 10 });
      if (!es.length) return jsonResponse({ ok: true, espaco, vazio: 'sem empresa' });
      const emp = (body.codigo && es.find(e => e.id === body.codigo)) || es[0];
      raiz = 'empresas/' + emp.id; info.empresas = es.map(e => ({ id: e.id, nome: e.nome })); info.usada = emp.id;
    }
    const cfg = await lerDoc(raiz + '/config/cfg_full');
    let lanc = await consultar(raiz, { from: [{ collectionId: 'lancamentos' }], limit: 5000 });
    info.totalLancamentos = lanc.length;
    const mes = String(body.mes || ''); const ano = Number(body.ano) || 0;
    if (mes) lanc = lanc.filter(l => l.mes === mes && (!ano || Number(l.ano) === ano));
    const out = { ok: true, espaco, info, cfg: cfg ? (cfg.json || null) : null, lancamentos: lanc.map(l => ({ id: l.id, desc: l.desc, val: l.val, tipo: l.tipo, cat: l.cat, mes: l.mes, ano: l.ano, dataTs: l.dataTs || null, recId: l._recId || null, movido: !!l.movidoParaEmpresa })) };
    if (espaco === 'empresa') out.notas = await consultar(raiz, { from: [{ collectionId: 'empnotas' }], limit: 3000 });
    if (body.dividas) { const d = await lerDoc(raiz + '/dividas/lista'); out.dividas = d ? (d.itens || []) : []; }
    return jsonResponse(out);
  }
  const QUERIES = {
    feedbacks: { from: [{ collectionId: 'feedbacks' }], orderBy: [{ field: { fieldPath: 'criadoEm' }, direction: 'DESCENDING' }], limit: 100 },
    planos_pendentes: { from: [{ collectionId: 'planos_pendentes' }], limit: 50 },
    users_planos: { from: [{ collectionId: 'users' }], select: { fields: [{ fieldPath: 'plano' }] }, limit: 5000 }
  };
  let q = QUERIES[nome];
  if (nome === 'iaUso') {
    const mes = String(body.mes || '');
    if (!/^\d{4}-\d{2}$/.test(mes)) return jsonResponse({ ok: false, erro: 'mes' }, 400);
    q = { from: [{ collectionId: 'iaUso' }], where: { fieldFilter: { field: { fieldPath: 'mes' }, op: 'EQUAL', value: { stringValue: mes } } }, limit: 2000 };
  }
  if (!q) return jsonResponse({ ok: false, erro: 'consulta desconhecida' }, 400);
  const token = await getGoogleAccessToken(sa, 'https://www.googleapis.com/auth/datastore');
  if (!token) return jsonResponse({ ok: false, erro: 'token' }, 502);
  const r = await fetch('https://firestore.googleapis.com/v1/projects/' + sa.project_id + '/databases/(default)/documents:runQuery', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: q })
  });
  if (!r.ok) return jsonResponse({ ok: false, erro: 'firestore ' + r.status }, 502);
  const docs = (await r.json()).filter(x => x.document).map(x => ({ id: x.document.name.split('/').pop(), f: x.document.fields || {} }));
  return jsonResponse({ ok: true, docs });
}

// Limpa o histórico do chat: tira a pergunta atual repetida, junta turnos seguidos do mesmo autor
// e garante que comece com o usuário e termine com a IA (o modelo novo recusa fora disso).
function limparHistorico(h, pergunta) {
  const a = Array.isArray(h) ? h.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()) : [];
  if (a.length && a[a.length - 1].role === 'user' && a[a.length - 1].content === pergunta) a.pop();
  const out = [];
  for (const m of a) {
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1] = { role: m.role, content: out[out.length - 1].content + '\n' + m.content };
    else out.push({ role: m.role, content: m.content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  if (out.length && out[out.length - 1].role === 'user') out.pop();
  return out;
}
