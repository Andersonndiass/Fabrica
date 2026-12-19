// Painel da Fabrica - servidor local (so 127.0.0.1). Sem dependencias.
// Uso: node server.js   ->  http://127.0.0.1:4777
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');

const PORTA = 4777;
// Rodando como .exe (pkg): o exe fica em D:\filtro_ttk\automacao\
const AUTO = process.pkg ? path.dirname(process.execPath) : path.resolve(__dirname, '..');
const REPO = path.resolve(AUTO, '..');                 // D:\filtro_ttk
const FABRICA = path.join(AUTO, 'fabrica.ps1');
const LOGS = path.join(AUTO, 'logs');
const TMP = path.join(AUTO, 'tmp');
const TRAVA = path.join(AUTO, 'fabrica.lock');
const MOTOR = path.join(REPO, 'pipeline', 'motor.md');
const TAREFAS = {
  manha: 'Fabrica 08h - Radar e lote',
  construcao: 'Fabrica 09h - Construcao QA fechamento',
  semanal: 'Fabrica seg 07h30 - Desempenho',
};
// Pastas cujos .md podem ser lidos e editados pelo painel
const EDITAVEIS = ['pipeline', 'filtros', 'trends', 'catalogo', 'aprendizados', 'desempenho', 'knowledge', 'metricas'];

let execucao = null; // { etapa, filho, inicio }
let proximasEtapas = []; // etapas que rodam em seguida, uma depois da outra
const descartados = [];   // ids descartados (fora da fila)
const ROTULO_ETAPA = { teste: 'Testar', manha: 'Radar e lote', construcao: 'Construção', semanal: 'Desempenho' };
function iniciarEtapa(etapa, extra = []) {
  const filho = rodar(etapa, extra);
  execucao = { etapa, filho, inicio: new Date().toISOString() };
  avisarMudanca('execucao');
  filho.on('exit', () => {
    execucao = null; avisarMudanca('execucao');
    const prox = proximasEtapas.shift();
    if (prox) setTimeout(() => { if (!execucao && !fs.existsSync(TRAVA)) iniciarEtapa(prox); else proximasEtapas = []; }, 1500);
  });
}
// ----- gravacao atomica: copia a versao atual para backups/, grava em .tmp e renomeia -----
// Tudo roda sincrono no unico thread do Node, entao as gravacoes ja saem em fila, uma por vez.
const BACKUPS = path.join(AUTO, 'backups');
const NA_AUTOMACAO = ['agentes.json', 'config.ps1'];
function nomeBackup(abs) {
  const base = path.basename(abs);
  const rel = path.dirname(abs) === AUTO && NA_AUTOMACAO.includes(base) ? base : path.relative(REPO, abs).replace(/[\\/]/g, '__');
  return `${rel}.${Date.now()}.bak`;
}
function escreverAtomico(abs, texto, { backup = true } = {}) {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (backup && fs.existsSync(abs)) { fs.mkdirSync(BACKUPS, { recursive: true }); fs.copyFileSync(abs, path.join(BACKUPS, nomeBackup(abs))); }
  const tmp = abs + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, texto, 'utf8');
  try { fs.renameSync(tmp, abs); }
  catch (e) { // arquivo aberto por outro programa no Windows: grava direto
    try { fs.writeFileSync(abs, texto, 'utf8'); } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
}
const lerJson = (f, padrao) => { try { return JSON.parse(ler(f)); } catch { return padrao; } };
const gravarJson = (f, obj) => escreverAtomico(f, JSON.stringify(obj, null, 2), { backup: false });
function anotarFicha(id, linha) {
  const f = path.join(REPO, 'filtros', id, 'ficha.md');
  const atual = ler(f);
  escreverAtomico(f, atual === null ? `# ${id}\n\n${linha}\n` : `${atual.replace(/\s*$/, '')}\n\n${linha}\n`);
}
const publicando = new Set();
const gerandoQR = new Set();
function acharQR(id) {
  for (const sub of ['assets', 'evidencias', '']) {
    const d = path.join(REPO, 'filtros', id, sub);
    let fs_ = []; try { fs_ = fs.readdirSync(d); } catch { continue; }
    const f = fs_.find(n => /qr.*\.(png|jpe?g)$/i.test(n) || /preview.*qr.*\.(png|jpe?g)$/i.test(n));
    if (f) return path.join(d, f);
  }
  return null;
}
const comandos = [];  // historico curto de comandos enviados
// Projeto do Effect House do filtro (para abrir e usar "Preview in TikTok")
function acharProjeto(id) {
  const base = path.join(REPO, 'filtros', id);
  for (const d of [path.join(base, 'projeto'), base]) {
    try { const f = fs.readdirSync(d).find(n => /\.ehproj$/i.test(n)); if (f) return path.join(d, f); } catch {}
  }
  return null;
}
// QR pelo agente em andamento (vale tambem depois de reabrir o painel: olha o motor.md)
function qrEmAndamento(id) {
  if (gerandoQR.has(id)) return true;
  const m = (ler(MOTOR) || '').trim();
  return m.includes(id) && /\bQR\b/.test(m);
}

const ler = (f) => { try { return fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };

function lerConfig() {
  const t = ler(path.join(AUTO, 'config.ps1')) || '';
  const m = t.match(/\$InicioAutomacao\s*=\s*'([^']+)'/);
  return { texto: t, inicio: m ? m[1] : '2026-11-23' };
}

function statusFicha(id) {
  const t = ler(path.join(REPO, 'filtros', id, 'ficha.md'));
  if (t === null || !t.replace(/^#.*$/gm, '').trim()) return 'nova';
  if (/DESCARTADO/.test(t)) return 'descartado';
  if (/BLOQUEADO/.test(t)) return 'bloqueado';
  if (/publicad|submetid|em revis/i.test(t)) return 'fechado';
  // so a ultima linha "QA:" decide (um PASS do Test performance nao e aprovacao)
  const qa = t.match(/^\W*QA\s*:[^\r\n]*/gm);
  if (qa) { const l = qa[qa.length - 1]; if (/FALHOU/.test(l)) return 'falhou'; if (/\bPASS\b/.test(l)) return 'pass'; }
  return 'em_andamento';
}

// Nome publico do filtro: do briefing (linha "Nome publico" ou titulo); se nao houver, do id
function nomeDoFiltro(id) {
  const b = ler(path.join(REPO, 'pipeline', 'briefings', id + '.md')) || '';
  const m = b.match(/^\s*-\s*\**\s*Nome\b[^:\n]{0,40}:\**\s*([^\n*|]{2,40})/im);
  if (m) return m[1].trim();
  return id.replace(/^\d{8}-\d{2}-/, '').split('-').map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}
function fila() {
  const { inicio } = lerConfig();
  const dir = path.join(REPO, 'pipeline', 'lotes');
  let arqs = [];
  try { arqs = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f) && f.slice(0, 10) >= inicio).sort(); } catch {}
  const vistos = new Set(); const itens = []; descartados.length = 0;
  for (const a of arqs) {
    for (const linha of (ler(path.join(dir, a)) || '').split(/\r?\n/)) {
      let m = linha.match(/^\s*\d+\.\s+(\d{8}-\d{2}-[a-z0-9-]+)\s*[-\u2014]\s*([^\u2014(-]+)/);
      if (!m) { const t = linha.match(/^\s*\|\s*\d+\s*\|\s*(\d{8}-\d{2}-[a-z0-9-]+)\s*\|/); if (t) m = [t[0], t[1], nomeDoFiltro(t[1])]; }
      if (!m || vistos.has(m[1])) continue;
      vistos.add(m[1]);
      if (statusFicha(m[1]) === 'descartado') { descartados.push(m[1]); continue; }
      const tent = parseInt(ler(path.join(AUTO, 'estado', m[1] + '.txt')) || '0', 10) || 0;
      const ficha = ler(path.join(REPO, 'filtros', m[1], 'ficha.md')) || '';
      const pv = ficha.match(/Preview(?: TikTok)?\s*(?:ID)?\s*[:=]\s*`?([A-Za-z0-9]{12,})/i);
      const ql = (ficha.match(/^[^\n]*(?:FALHOU|BLOQUEADO)[^\n]*$/m) || [''])[0].replace(/^[\s>*#\-|]*(QA\s*:\s*)?/i, '').replace(/\*\*/g, '').trim();
      const motivo = ql ? ql.replace(/^(FALHOU|BLOQUEADO)\s*:?\s*/i, '').slice(0, 280) : '';
      const causa = /n[aã]o constru[ií]do|sem projeto|sem script/i.test(motivo) ? 'nao_construido' : '';
      itens.push({ id: m[1], nome: m[2].trim(), lote: a, status: statusFicha(m[1]), tentativas: tent, motivo, causa,
                   qr: !!acharQR(m[1]), preview: pv ? pv[1] : null, publicando: publicando.has(m[1]), gerandoQR: qrEmAndamento(m[1]), temProjeto: !!acharProjeto(m[1]),
                   temFicha: fs.existsSync(path.join(REPO, 'filtros', m[1], 'ficha.md')),
                   temBriefing: fs.existsSync(path.join(REPO, 'pipeline', 'briefings', m[1] + '.md')) });
    }
  }
  const prio = lerLista(ARQ_PRIO), pz = new Set(lerLista(ARQ_PAUSA));
  const pos = id => { const i = prio.indexOf(id); return i < 0 ? 1e6 : i; };
  const ordem = new Map(itens.map((x, i) => [x.id, i]));
  for (const it of itens) it.pausado = pz.has(it.id);
  return itens.sort((a, b) => pos(a.id) - pos(b.id) || ordem.get(a.id) - ordem.get(b.id));
}

// ----- agentes (agentes.json): o painel cria, edita, ativa e exclui -----
const ARQ_AGENTES = path.join(AUTO, 'agentes.json');
const PAPEIS = ['coordenador', 'construtor', 'auxiliar', 'apoio'];
const FERRAMENTAS = ['claude', 'codex', 'gemini', 'opencode', 'personalizado'];
const PADRAO_AGENTES = [
  { id: 'coordenador', nome: 'Coordenador', papel: 'coordenador', ferramenta: 'claude', modelo: 'sonnet', ativo: true, ordem: 1, timeoutMin: 0, descricao: 'Revisa, faz o QA e publica quando você aprova' },
  { id: 'construtorA', nome: 'Construtor A', papel: 'construtor', ferramenta: 'codex', modelo: 'gpt-6.2-sol', ativo: true, ordem: 1, timeoutMin: 0, descricao: 'Constrói no Effect House' },
  { id: 'construtorB', nome: 'Construtor B', papel: 'construtor', ferramenta: 'gemini', modelo: '', ativo: true, ordem: 2, timeoutMin: 0, descricao: 'Reserva quando o A fica sem tokens' },
  { id: 'construtorC', nome: 'Construtor C', papel: 'construtor', ferramenta: 'opencode', modelo: '', ativo: false, ordem: 3, timeoutMin: 0, comEhai: true, descricao: 'Reserva gratuita pelo FreeLLMAPI' },
  { id: 'auxiliar', nome: 'Auxiliar', papel: 'auxiliar', ferramenta: 'opencode', modelo: '', ativo: true, ordem: 1, timeoutMin: 0, descricao: 'Radar, briefings, fechamento e semanal (grátis)' },
];
function lerAgentes() {
  try { const j = JSON.parse(ler(ARQ_AGENTES)); if (Array.isArray(j.agentes)) return j.agentes; } catch {}
  return PADRAO_AGENTES.map(a => ({ ...a }));
}
function salvarAgentes(lista) { escreverAtomico(ARQ_AGENTES, JSON.stringify({ agentes: lista }, null, 2)); }
function idDoNome(nome, lista) {
  const base = (nome.normalize('NFD').replace(/[\u0300-\u036f]/g, '').match(/[A-Za-z0-9]+/g) || ['agente'])
    .map((w, i) => i ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase()).join('').replace(/^[0-9]+/, '') || 'agente';
  let id = base.slice(0, 28), n = 2;
  while (lista.some(a => a.id === id)) id = base.slice(0, 26) + n++;
  return id;
}
// Valida e normaliza o que veio do formulario; devolve { erro } ou { agente }
function validarAgente(e) {
  const nome = String(e.nome || '').trim();
  if (!nome || nome.length > 40 || /[\u0000-\u001f<>]/.test(nome)) return { erro: 'Dê um nome de até 40 caracteres.' };
  if (!PAPEIS.includes(e.papel)) return { erro: 'Escolha um papel.' };
  if (!FERRAMENTAS.includes(e.ferramenta)) return { erro: 'Escolha uma ferramenta.' };
  const modelo = String(e.modelo || '').trim();
  if (!/^[\w.:\/@+\-]{0,80}$/.test(modelo)) return { erro: 'O modelo só pode ter letras, números e . : / @ + - (sem espaços).' };
  const descricao = String(e.descricao || '').trim().slice(0, 120).replace(/[\u0000-\u001f]/g, ' ');
  const ordem = Math.min(99, Math.max(1, parseInt(e.ordem, 10) || 1));
  const timeoutMin = Math.min(180, Math.max(0, parseInt(e.timeoutMin, 10) || 0));
  const instrucoes = String(e.instrucoes || '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 4000).trim();
  const a = { nome, papel: e.papel, ferramenta: e.ferramenta, modelo, ativo: e.ativo !== false, ordem, timeoutMin, descricao };
  if (instrucoes) a.instrucoes = instrucoes;
  if (e.ferramenta === 'opencode') a.comEhai = e.papel === 'construtor' || !!e.comEhai;
  if (e.ferramenta === 'personalizado') {
    const exe = String(e.executavel || '').trim(), args = String(e.argumentos || '').trim();
    if (!/^[\w.\\:\/ ()\-]{1,200}$/.test(exe) || /[&|;<>^%"`]/.test(exe)) return { erro: 'Informe o programa (ex.: aider ou C:\\Ferramentas\\agente.exe).' };
    if (args.length > 400 || /[\r\n&|;<>^%`]/.test(args)) return { erro: 'Os argumentos não podem ter & | ; < > ^ % nem quebra de linha.' };
    a.executavel = exe; a.argumentos = args;
  }
  return { agente: a };
}
// Regras que mantem a fabrica funcionando
function conferirEquipe(lista) {
  if (!lista.some(a => a.ativo && a.papel === 'coordenador')) return 'Precisa haver pelo menos um Coordenador ativo.';
  if (!lista.some(a => a.ativo && a.papel === 'construtor')) return 'Precisa haver pelo menos um Construtor ativo.';
  return null;
}
function agenteNoMotor(a) {
  const m = (ler(MOTOR) || '').trim();
  const at = agenteAtivo();
  return (!/^LIVRE/i.test(m) && m.startsWith(a.nome + ' ')) || (at && at.agente === a.id.replace(/[^A-Za-z0-9]/g, ''));
}
const CUSTO = { claude: 'Plano Claude', codex: 'Plano Codex', gemini: 'Cota Google', opencode: 'Grátis', personalizado: 'Programa próprio' };
const MODELO_PADRAO = { claude: 'sonnet', codex: 'padrão do Codex', gemini: 'padrão do Gemini', opencode: 'FreeLLMAPI auto', personalizado: '' };
function agentes() {
  return lerAgentes().map(a => ({ ...a, modeloRotulo: a.modelo || MODELO_PADRAO[a.ferramenta] || '', custo: CUSTO[a.ferramenta] || '' }));
}
// ----- configuracao em formulario (so campos conhecidos do config.ps1) -----
const CAMPOS = {
  MaxFiltrosPorLote: { tipo: 'int', min: 1, max: 10 }, MaxPendentesParaNovoLote: { tipo: 'int', min: 1, max: 50 },
  TimeoutConstrucaoMin: { tipo: 'int', min: 5, max: 180 }, TimeoutCoordenadorMin: { tipo: 'int', min: 5, max: 180 }, TimeoutAuxiliarMin: { tipo: 'int', min: 5, max: 180 },
  GratisPrimeiro: { tipo: 'bool' }, ClaudeViaFreeLLM: { tipo: 'bool' }, CodexViaFreeLLM: { tipo: 'bool' }, FreeLlmUrl: { tipo: 'url' },
};
const reCampo = (k) => new RegExp('^(\\$' + k + '\\s*=\\s*)([^\\r\\n#]*?)([ \\t]*(#[^\\r\\n]*)?)$', 'm');
function lerCampos(t = lerConfig().texto) {
  const r = {};
  for (const [k, c] of Object.entries(CAMPOS)) {
    const m = t.match(reCampo(k)); if (!m) continue; const v = m[2].trim();
    r[k] = c.tipo === 'int' ? parseInt(v, 10) : c.tipo === 'bool' ? /^\$true$/i.test(v) : v.replace(/^'|'$/g, '');
  }
  return r;
}
function gravarCampos(novos) {
  const f = path.join(AUTO, 'config.ps1'); let t = ler(f); if (t === null) return 'config.ps1 nao encontrado';
  for (const [k, v] of Object.entries(novos || {})) {
    const c = CAMPOS[k]; if (!c) continue;
    let lit;
    if (c.tipo === 'int') { const n = parseInt(v, 10); if (!(n >= c.min && n <= c.max)) return `${k}: use um número de ${c.min} a ${c.max}.`; lit = String(n); }
    else if (c.tipo === 'bool') lit = v ? '$true' : '$false';
    else { if (!/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(String(v))) return 'Endereço do FreeLLMAPI: use http://127.0.0.1:PORTA.'; lit = `'${v}'`; }
    if (!reCampo(k).test(t)) return `${k} não existe no config.ps1.`;
    t = t.replace(reCampo(k), (_, a, b, c2) => a + lit + (c2 || ''));
  }
  escreverAtomico(f, t); return null;
}
function freeLlm() {
  const url = lerCampos().FreeLlmUrl || 'http://127.0.0.1:31415';
  return new Promise(ok => {
    let u; try { u = new URL(url + '/v1/models'); } catch { return ok({ url, noAr: false }); }
    const r = http.get({ host: u.hostname, port: u.port, path: u.pathname, timeout: 2500 }, (res) => {
      let d = ''; res.on('data', c => { d += c; if (d.length > 5e5) res.destroy(); });
      res.on('end', () => { let n = null; try { n = (JSON.parse(d).data || []).length; } catch {} ok({ url, noAr: true, status: res.statusCode, modelos: n }); });
    });
    r.on('timeout', () => { r.destroy(); ok({ url, noAr: false }); }); r.on('error', () => ok({ url, noAr: false }));
  });
}


// ----- saude dos agentes: le a ultima saida e explica o problema em portugues -----
function saudeAgentes() {
  const out = {}; const agora = Date.now();
  for (const a of lerAgentes()) {
    const tag = String(a.id).replace(/[^A-Za-z0-9]/g, '');
    const f = path.join(TMP, tag + '-saida.txt'); let st = null; try { st = fs.statSync(f); } catch {}
    if (!st) { out[a.id] = { estado: 'desconhecido' }; continue; }
    const t = (ler(f) || ''); const baixo = t.slice(-6000);
    const h = { estado: 'ok', em: new Date(st.mtimeMs).toISOString() };
    let m;
    if (/All models exhausted/i.test(baixo)) {
      const mm = baixo.match(/(\d+) models? lacks? tool-calling/i) || baixo.match(/(\d+) model lacks tool-calling/i);
      const rl = baixo.match(/(\d+) rate-limited/i); const seg = baixo.match(/Soonest reset ~(\d+)s/i);
      h.estado = 'sem_modelo'; h.titulo = 'Nenhum modelo grátis serve agora';
      h.msg = `O FreeLLMAPI não achou um modelo livre que aceite ferramentas${rl ? ` (${rl[1]} no limite` : ''}${mm ? `${rl ? ', ' : ' ('}${mm[1]} sem ferramentas` : ''}${rl || mm ? ')' : ''}. Escolha um modelo testado na edição do agente.`;
      if (seg) h.voltaEm = new Date(st.mtimeMs + (+seg[1]) * 1000).toISOString();
      h.acao = 'modelo';
    } else if (/quota|rate.?limit|limite de uso|usage limit|resource_exhausted|\b429\b|out of (credits|usage)|hit your .{0,20}limit/i.test(baixo) && !/__EXIT__=0/.test(baixo)) {
      h.estado = 'sem_cota'; h.titulo = 'Sem cota agora';
      let volta = null;
      if ((m = baixo.match(/retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i))) volta = st.mtimeMs + (((+m[1] || 0) * 60 + (+m[2] || 0)) * 60 + (+m[3] || 0)) * 1000;
      else if ((m = baixo.match(/resets? (?:at )?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i))) {
        let hh = +m[1] % 12 + (/pm/i.test(m[3]) ? 12 : 0); const d = new Date(st.mtimeMs - 3 * 3600e3); d.setUTCHours(hh + 3, +m[2] || 0, 0, 0); volta = d.getTime(); if (volta < st.mtimeMs) volta += 864e5;
      }
      if (volta) h.voltaEm = new Date(volta).toISOString();
      h.msg = a.ferramenta === 'gemini' ? 'A cota gratuita do Gemini acabou.' : a.ferramenta === 'claude' ? 'O limite do plano Claude acabou.' : a.ferramenta === 'codex' ? 'A cota do Codex acabou.' : 'O provedor recusou por limite de uso.';
      h.acao = 'trocar';
      if (volta && volta < agora) { h.estado = 'ok'; delete h.titulo; delete h.msg; delete h.acao; h.nota = 'O limite já deve ter voltado.'; }
    } else if (/no_project/i.test(baixo) && a.papel === 'construtor') {
      h.estado = 'aviso'; h.titulo = 'Não conseguiu criar o projeto'; h.msg = 'O agente tentou abrir um projeto que ainda não existe no Effect House. Costuma funcionar em outra tentativa com um modelo melhor.'; h.acao = 'modelo';
    } else if (/ENOENT|nao e reconhecido|is not recognized|cannot find/i.test(baixo.slice(-1500))) {
      h.estado = 'erro'; h.titulo = 'Programa não encontrado'; h.msg = 'A ferramenta deste agente não está instalada ou não está no PATH.'; h.acao = 'config';
    }
    if (h.voltaEm && new Date(h.voltaEm).getTime() < agora && h.estado !== 'ok') { h.voltaEm = null; }
    out[a.id] = h;
  }
  return out;
}


// ----- tokens por agente e por tarefa: cruza cada passo dos logs com o uso de tokens no mesmo intervalo -----
let cacheTokEv = { em: 0, desde: 0, ev: null };
function eventosTokens(desde) {
  if (cacheTokEv.ev && cacheTokEv.desde <= desde && Date.now() - cacheTokEv.em < 60000) return cacheTokEv.ev;
  const ev = [];
  // Claude Code: uma linha por resposta
  const rc = path.join(HOME_U, '.claude', 'projects'); const vistos = new Set();
  let dirs = []; try { dirs = fs.readdirSync(rc).filter(d => /filtro[-_]ttk/i.test(d)); } catch {}
  for (const d of dirs) for (const f of arquivosRecentes(path.join(rc, d), '.jsonl', desde)) lerLinhasJson(f, o => {
    const u = o.message && o.message.usage; if (o.type !== 'assistant' || !u) return; if (o.cwd && !daFabrica(o.cwd)) return;
    const ts = Date.parse(o.timestamp || ''); if (!(ts >= desde)) return;
    const id = (o.message.id || '') + (o.requestId || ''); if (id && vistos.has(id)) return; if (id) vistos.add(id);
    ev.push({ ts, fonte: 'claude', tokens: (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), saida: u.output_tokens || 0 });
  });
  // Codex: total de cada sessao, no horario em que comecou
  const rx = path.join(process.env.CODEX_HOME || path.join(HOME_U, '.codex'), 'sessions');
  for (const f of arquivosRecentes(rx, '.jsonl', desde)) { let cwd = '', ult = null, ts = null;
    lerLinhasJson(f, o => { const p = o.payload || {}; if (o.type === 'session_meta') { cwd = p.cwd || ''; ts = Date.parse(p.timestamp || o.timestamp || ''); } if (p.type === 'token_count' && p.info && p.info.total_token_usage) ult = p.info.total_token_usage; });
    if (ult && daFabrica(cwd) && ts >= desde) ev.push({ ts, fonte: 'codex', tokens: (ult.input_tokens || 0) + (ult.output_tokens || 0), saida: ult.output_tokens || 0 }); }
  // FreeLLMAPI: cada pedido, com o programa que pediu
  const { db } = abrirBancoFL();
  if (db) { try { const cr = colunas(db, 'requests'); const since = new Date(desde).toISOString().replace('T', ' ').slice(0, 19);
      for (const r of db.prepare(`SELECT created_at, input_tokens, output_tokens, ${cr.has('client_agent') ? 'client_agent' : "'' AS client_agent"} FROM requests WHERE created_at >= ?`).all(since))
        ev.push({ ts: Date.parse(String(r.created_at).replace(' ', 'T') + 'Z'), fonte: 'fl:' + String(r.client_agent || '').toLowerCase(), tokens: Number(r.input_tokens || 0) + Number(r.output_tokens || 0), saida: Number(r.output_tokens || 0) });
    } catch {} finally { try { db.close(); } catch {} } }
  ev.sort((a, b) => a.ts - b.ts);
  cacheTokEv = { em: Date.now(), desde, ev }; return ev;
}
function fontesDaFerramenta(f) {
  const c = lerCampos();
  if (f === 'claude') return c.ClaudeViaFreeLLM ? ['claude', 'fl:claude-code'] : ['claude'];
  if (f === 'codex') return c.CodexViaFreeLLM ? ['codex', 'fl:codex'] : ['codex'];
  if (f === 'opencode') return ['fl:opencode', 'fl:', 'fl:outro'];
  return [];
}
function somaTokens(ev, fontes, ini, fim) {
  if (!fontes.length) return null; let t = 0, n = 0;
  let lo = 0, hi = ev.length; while (lo < hi) { const m = (lo + hi) >> 1; if (ev[m].ts < ini) lo = m + 1; else hi = m; }
  for (let i = lo; i < ev.length && ev[i].ts <= fim; i++) if (fontes.includes(ev[i].fonte)) { t += ev[i].tokens; n++; }
  return { tokens: t, pedidos: n };
}
function tokensDosPassos(runs, desde) {
  const ev = eventosTokens(desde); const ags = lerAgentes(); const porTag = {}; for (const a of ags) porTag[a.id.replace(/[^A-Za-z0-9]/g, '')] = a;
  for (const r of runs) for (let i = 0; i < r.passos.length; i++) {
    const p = r.passos[i]; const a = porTag[p.agente]; if (!a) continue;
    const ini = new Date(`${r.data}T${p.inicio}`).getTime() - 5000;
    let fimH = p.fim || (r.passos[i + 1] && r.passos[i + 1].inicio) || r.fim; let fim = fimH ? new Date(`${r.data}T${fimH}`).getTime() : ini + 3600e3; if (fim < ini) fim += 864e5;
    const s = somaTokens(ev, fontesDaFerramenta(a.ferramenta), ini, fim + 30000);
    p.tokens = s ? s.tokens : null; p.pedidos = s ? s.pedidos : null; p.semMedida = !s;
  }
}
// ----- atividade e auditoria: o que cada agente fez, quando e com que resultado -----
function segDe(h) { const m = String(h || '').match(/^(\d\d):(\d\d)(?::(\d\d))?/); return m ? (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3] || 0) : null; }
function atividade(dias) {
  dias = Math.max(7, Math.min(180, +dias || 30));
  const hoje = new Date(); const iso = d => d.toLocaleDateString('sv-SE');
  const ini = new Date(hoje.getTime() - (dias - 1) * 864e5); const inicioStr = iso(ini);
  const ags = lerAgentes(); const porTag = {}; for (const a of ags) porTag[a.id.replace(/[^A-Za-z0-9]/g, '')] = a;
  const mapa = {}; for (let i = 0; i < dias; i++) { const d = iso(new Date(ini.getTime() + i * 864e5)); mapa[d] = { data: d, passos: 0, seg: 0, falhas: 0, semCota: 0, comandos: 0, porAgente: {} }; }
  const por = {}; for (const a of ags) por[a.id] = { id: a.id, nome: a.nome, ferramenta: a.ferramenta, papel: a.papel, ativo: a.ativo !== false, passos: 0, seg: 0, ok: 0, falhas: 0, semCota: 0, comandos: 0, ultima: null, filtros: new Set(), dias: {}, tokens: 0, medido: fontesDaFerramenta(a.ferramenta).length > 0, tokDias: {} };
  const eventos = []; const etapas = {};
  const runs = execucoes(Math.min(400, dias * 4 + 10)).filter(r => r.data >= inicioStr);
  try { tokensDosPassos(runs, ini.getTime() - 864e5); } catch {}
  const tarefas = {};
  for (const r of runs) {
    etapas[r.etapa] = (etapas[r.etapa] || 0) + 1;
    eventos.push({ ts: r.data + 'T' + r.inicio, ator: 'Você', tipo: 'execucao', acao: `Iniciou ${({ construcao: 'a construção', manha: 'o radar e lote', semanal: 'o desempenho semanal', teste: 'o teste dos agentes', qa: 'o QA', qr: 'o QR', publicar: 'a publicação' })[r.etapa] || r.etapa}`, alvo: '', resultado: r.resultado === 'ok' ? 'ok' : r.resultado === 'rodando' ? 'rodando' : 'falha', detalhe: r.avisos.length ? r.avisos[r.avisos.length - 1].texto : '' });
    for (const p of r.passos) {
      const a = porTag[p.agente]; const dia = mapa[r.data]; if (!dia) continue;
      let seg = 0; const s0 = segDe(p.inicio), s1 = segDe(p.fim); if (s0 !== null && s1 !== null) { seg = s1 - s0; if (seg < 0) seg += 86400; }
      const id = a ? a.id : p.agente; const x = por[id] || (por[id] = { id, nome: p.nome || id, ferramenta: '', papel: '', ativo: false, passos: 0, seg: 0, ok: 0, falhas: 0, semCota: 0, comandos: 0, ultima: null, filtros: new Set(), dias: {} });
      x.passos++; x.seg += seg; dia.passos++; dia.seg += seg;
      if (p.tokens) { x.tokens = (x.tokens || 0) + p.tokens; x.tokDias[r.data] = (x.tokDias[r.data] || 0) + p.tokens; dia.tokens = (dia.tokens || 0) + p.tokens; }
      const chT = (p.filtro || '') + '|' + r.etapa; const tk = tarefas[chT] || (tarefas[chT] = { filtro: p.filtro || '', etapa: r.etapa, tokens: 0, seg: 0, passos: 0, falhas: 0, agentes: {}, ultima: '' });
      tk.tokens += p.tokens || 0; tk.seg += seg; tk.passos++; if (p.resultado !== 'ok') tk.falhas++; tk.agentes[id] = (tk.agentes[id] || 0) + (p.tokens || 0); const tu = r.data + 'T' + (p.inicio || r.inicio); if (tu > tk.ultima) tk.ultima = tu;
      const pa = dia.porAgente[id] || (dia.porAgente[id] = { passos: 0, seg: 0 }); pa.passos++; pa.seg += seg;
      x.dias[r.data] = (x.dias[r.data] || 0) + 1;
      if (p.resultado === 'ok') x.ok++; else if (p.resultado === 'sem_tokens') { x.semCota++; dia.semCota++; } else { x.falhas++; dia.falhas++; }
      if (p.filtro) x.filtros.add(p.filtro);
      const t = r.data + 'T' + (p.inicio || r.inicio); if (!x.ultima || t > x.ultima) x.ultima = t;
      eventos.push({ ts: t, ator: x.nome, agente: id, tipo: 'passo', acao: p.titulo || `Trabalhou na etapa ${r.etapa}`, alvo: p.filtro || '', resultado: p.resultado === 'ok' ? 'ok' : p.resultado === 'sem_tokens' ? 'sem_cota' : 'falha', duracao: seg, tokens: p.tokens });
    }
  }
  // comandos enviados pela tela Comandos
  let arqsC = []; try { arqsC = fs.readdirSync(LOGS).filter(f => /^\d{4}-\d{2}-\d{2}-comando\.log$/.test(f) && f.slice(0, 10) >= inicioStr); } catch {}
  for (const f of arqsC) {
    const data = f.slice(0, 10); let ag = null, hora = null;
    for (const l of (ler(path.join(LOGS, f)) || '').split(/\r?\n/)) {
      const m = l.match(/^\[(\d\d:\d\d):\d\d\] ?(.*)$/); if (!m) continue; let x;
      if ((x = m[2].match(/^=== COMANDO para (\S+) ===/))) { ag = x[1]; hora = m[1]; const d = mapa[data]; if (d) d.comandos++; if (por[ag]) por[ag].comandos++; continue; }
      if (ag && (x = m[2].match(/^PEDIDO: (.*)$/))) eventos.push({ ts: data + 'T' + hora, ator: 'Você', tipo: 'comando', acao: 'Enviou um comando', alvo: (por[ag] ? por[ag].nome : ag), resultado: 'ok', detalhe: x[1].slice(0, 160) });
    }
  }
  // edicoes feitas pelo painel (cada gravacao guarda um backup)
  for (const b of backups()) { const d = b.quando.slice(0, 10); const dl = iso(new Date(b.quando)); if (dl < inicioStr) continue;
    const tl = new Date(b.quando); const hh = tl.toLocaleTimeString('sv-SE'); eventos.push({ ts: dl + 'T' + hh, ator: 'Você', tipo: 'edicao', acao: b.tipo === 'agentes' ? 'Alterou os agentes' : b.tipo === 'config' ? 'Alterou a configuração' : b.tipo === 'fichas' ? 'Editou uma ficha' : b.tipo === 'briefings' ? 'Editou um briefing' : 'Editou um arquivo', alvo: b.original, resultado: 'ok' }); }
  const lista = Object.values(por).map(x => ({ id: x.id, nome: x.nome, ferramenta: x.ferramenta, papel: x.papel, ativo: x.ativo, passos: x.passos, minutos: Math.round(x.seg / 60), ok: x.ok, falhas: x.falhas, semCota: x.semCota, comandos: x.comandos, ultima: x.ultima, filtros: x.filtros.size, taxa: x.passos ? Math.round(100 * x.ok / x.passos) : null, mediaSeg: x.passos ? Math.round(x.seg / x.passos) : 0,
    serie: Object.keys(mapa).slice(-14).map(d => x.dias[d] || 0), tokens: x.tokens || 0, medido: !!x.medido, tokPorPasso: x.passos ? Math.round((x.tokens || 0) / x.passos) : 0, serieTok: Object.keys(mapa).slice(-14).map(d => (x.tokDias || {})[d] || 0) })).sort((a, b) => b.passos - a.passos);
  const diasArr = Object.values(mapa).map(d => ({ data: d.data, tokens: d.tokens || 0, passos: d.passos, minutos: Math.round(d.seg / 60), falhas: d.falhas, semCota: d.semCota, comandos: d.comandos, nivel: d.passos + d.comandos, porAgente: d.porAgente }));
  const tot = diasArr.reduce((t, d) => ({ passos: t.passos + d.passos, minutos: t.minutos + d.minutos, falhas: t.falhas + d.falhas, semCota: t.semCota + d.semCota, comandos: t.comandos + d.comandos }), { passos: 0, minutos: 0, falhas: 0, semCota: 0, comandos: 0 });
  const f = fila();
  const filtros = { total: f.length, aprovados: f.filter(x => x.status === 'pass').length, falharam: f.filter(x => x.status === 'falhou' || x.status === 'bloqueado').length, publicados: f.filter(x => x.status === 'fechado').length };
  eventos.sort((a, b) => b.ts.localeCompare(a.ts));
  const nomeF = {}; for (const it of f) nomeF[it.id] = it.nome;
  const listaTarefas = Object.values(tarefas).map(t => ({ ...t, nome: t.filtro ? (nomeF[t.filtro] || nomeDoFiltro(t.filtro)) : '', minutos: Math.round(t.seg / 60), agentes: Object.entries(t.agentes).map(([id, tok]) => ({ id, nome: (por[id] || {}).nome || id, tokens: tok })).sort((a, b) => b.tokens - a.tokens) })).sort((a, b) => b.tokens - a.tokens || b.passos - a.passos).slice(0, 200);
  const tokTot = lista.reduce((t, a) => t + (a.tokens || 0), 0);
  return { tarefas: listaTarefas, dias, de: inicioStr, ate: iso(hoje), totais: { ...tot, tokens: tokTot, execucoes: runs.length, taxa: tot.passos ? Math.round(100 * (tot.passos - tot.falhas - tot.semCota) / tot.passos) : null, diasAtivos: diasArr.filter(d => d.nivel > 0).length }, filtros, etapas, agentes: lista, porDia: diasArr, eventos: eventos.slice(0, 400) };
}

// ----- consumo de tokens: FreeLLMAPI (banco SQLite do app), Claude Code e Codex (sessoes locais) -----
const HOME_U = process.env.USERPROFILE || process.env.HOME || '';
const ARQ_FL_DB = path.join(process.env.APPDATA || path.join(HOME_U, 'AppData', 'Roaming'), 'FreeLLMAPI', 'freeapi.db');
let cacheConsumo = { chave: '', em: 0, dados: null };
function abrirBancoFL() {
  let sqlite; try { sqlite = require('node:sqlite'); } catch { return { erro: 'Esta versão do painel não lê SQLite.' }; }
  if (!fs.existsSync(ARQ_FL_DB)) return { erro: 'Banco do FreeLLMAPI não encontrado em ' + ARQ_FL_DB };
  try { return { db: new sqlite.DatabaseSync(ARQ_FL_DB, { readOnly: true }) }; } catch (e1) {
    // banco em uso: le uma copia (com o -wal) em tmp
    try {
      fs.mkdirSync(TMP, { recursive: true }); const dst = path.join(TMP, 'freeapi-copia.db');
      fs.copyFileSync(ARQ_FL_DB, dst); for (const x of ['-wal']) { try { fs.copyFileSync(ARQ_FL_DB + x, dst + x); } catch { try { fs.unlinkSync(dst + x); } catch {} } }
      return { db: new sqlite.DatabaseSync(dst) };
    } catch (e2) { return { erro: 'Não consegui abrir o banco do FreeLLMAPI: ' + e2.message }; }
  }
}
function colunas(db, t) { try { return new Set(db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name)); } catch { return new Set(); } }
function consumoFreeLlm(dias) {
  const { db, erro } = abrirBancoFL(); if (!db) return { ok: false, erro };
  try {
    const cr = colunas(db, 'requests'), cm = colunas(db, 'models');
    const since = new Date(Date.now() - dias * 864e5).toISOString().replace('T', ' ').slice(0, 19);
    const cli = cr.has('client_agent') ? "COALESCE(NULLIF(client_agent,''),'outro')" : "'—'";
    const preco = cm.has('paid_input_per_m') ? `CASE WHEN r.status='success' THEN r.input_tokens*COALESCE(m.paid_input_per_m,0.20)/1e6 + r.output_tokens*COALESCE(m.paid_output_per_m,0.80)/1e6 ELSE 0 END` : '0';
    const base = `FROM requests r LEFT JOIN models m ON m.platform=r.platform AND m.model_id=r.model_id WHERE r.created_at >= ?`;
    const tot = db.prepare(`SELECT COUNT(*) n, SUM(r.status='success') ok, SUM(r.status='error') err, COALESCE(SUM(r.input_tokens),0) ent, COALESCE(SUM(r.output_tokens),0) sai, COALESCE(SUM(${preco}),0) valor ${base}`).get(since);
    const porDia = db.prepare(`SELECT date(r.created_at,'localtime') d, COUNT(*) n, SUM(r.input_tokens) ent, SUM(r.output_tokens) sai, SUM(r.status='error') err ${base} GROUP BY d ORDER BY d`).all(since);
    const porCliente = db.prepare(`SELECT ${cli.replace(/client_agent/g, 'r.client_agent')} nome, COUNT(*) n, SUM(r.input_tokens)+SUM(r.output_tokens) tokens, SUM(r.status='error') err, COALESCE(SUM(${preco}),0) valor ${base} GROUP BY nome ORDER BY n DESC LIMIT 12`).all(since);
    const porProv = db.prepare(`SELECT r.platform nome, COUNT(*) n, SUM(r.input_tokens)+SUM(r.output_tokens) tokens, SUM(r.status='error') err ${base} GROUP BY nome ORDER BY n DESC LIMIT 12`).all(since);
    const porModelo = db.prepare(`SELECT r.model_id nome, r.platform prov, COUNT(*) n, SUM(r.input_tokens)+SUM(r.output_tokens) tokens, SUM(r.status='error') err ${base} GROUP BY r.platform, r.model_id ORDER BY tokens DESC LIMIT 10`).all(since);
    const erros = db.prepare(`SELECT substr(COALESCE(r.error,''),1,90) nome, COUNT(*) n ${base} AND r.status='error' GROUP BY nome ORDER BY n DESC LIMIT 6`).all(since);
    const num = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'bigint' ? Number(v) : v]));
    return { ok: true, total: num(tot), porDia: porDia.map(num), porCliente: porCliente.map(num), porProvedor: porProv.map(num), porModelo: porModelo.map(num), erros: erros.map(num) };
  } catch (e) { return { ok: false, erro: 'Erro ao ler o banco do FreeLLMAPI: ' + e.message }; }
  finally { try { db.close(); } catch {} }
}
function modelosComFerramentas() {
  const { db } = abrirBancoFL(); if (!db) return null;
  try { if (!colunas(db, 'models').has('supports_tools')) return null;
    return db.prepare(`SELECT model_id, platform, display_name FROM models WHERE supports_tools=1 AND enabled=1`).all();
  } catch { return null; } finally { try { db.close(); } catch {} }
}
function lerLinhasJson(f, cada) { let t; try { t = fs.readFileSync(f, 'utf8'); } catch { return; } for (const l of t.split('\n')) { if (!l || l[0] !== '{') continue; let o; try { o = JSON.parse(l); } catch { continue; } cada(o); } }
function arquivosRecentes(raiz, ext, desde, prof = 0, out = []) {
  if (prof > 5 || out.length > 4000) return out; let ents = []; try { ents = fs.readdirSync(raiz, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) { const f = path.join(raiz, e.name); if (e.isDirectory()) arquivosRecentes(f, ext, desde, prof + 1, out); else if (e.name.endsWith(ext)) { try { if (fs.statSync(f).mtimeMs >= desde) out.push(f); } catch {} } }
  return out;
}
const daFabrica = c => /filtro[_-]ttk/i.test(String(c || ''));
function consumoClaude(dias) {
  const raiz = path.join(HOME_U, '.claude', 'projects'); if (!fs.existsSync(raiz)) return { ok: false, erro: 'Pasta de sessões do Claude Code não encontrada.' };
  const desde = Date.now() - dias * 864e5; const vistos = new Set(); const dia = {}; const mod = {};
  const t = { n: 0, ent: 0, sai: 0, cacheLe: 0, cacheGrava: 0 };
  let dirs = []; try { dirs = fs.readdirSync(raiz).filter(d => /filtro[-_]ttk/i.test(d)); } catch {}
  for (const d of dirs) for (const f of arquivosRecentes(path.join(raiz, d), '.jsonl', desde)) lerLinhasJson(f, o => {
    const u = o.message && o.message.usage; if (o.type !== 'assistant' || !u) return;
    if (o.cwd && !daFabrica(o.cwd)) return;
    const ts = Date.parse(o.timestamp || ''); if (!(ts >= desde)) return;
    const id = (o.message.id || '') + (o.requestId || ''); if (id && vistos.has(id)) return; if (id) vistos.add(id);
    const ent = u.input_tokens || 0, sai = u.output_tokens || 0, cl = u.cache_read_input_tokens || 0, cg = u.cache_creation_input_tokens || 0;
    t.n++; t.ent += ent; t.sai += sai; t.cacheLe += cl; t.cacheGrava += cg;
    const k = new Date(ts).toLocaleDateString('sv-SE'); const x = dia[k] || (dia[k] = { d: k, n: 0, ent: 0, sai: 0 }); x.n++; x.ent += ent + cl + cg; x.sai += sai;
    const m = o.message.model || '?'; const y = mod[m] || (mod[m] = { nome: m, n: 0, tokens: 0 }); y.n++; y.tokens += ent + sai + cl + cg;
  });
  return { ok: true, total: t, porDia: Object.values(dia).sort((a, b) => a.d.localeCompare(b.d)), porModelo: Object.values(mod).sort((a, b) => b.tokens - a.tokens) };
}
function consumoCodex(dias) {
  const raiz = path.join(process.env.CODEX_HOME || path.join(HOME_U, '.codex'), 'sessions'); if (!fs.existsSync(raiz)) return { ok: false, erro: 'Pasta de sessões do Codex não encontrada.' };
  const desde = Date.now() - dias * 864e5; const dia = {}; const t = { n: 0, ent: 0, sai: 0, cacheLe: 0 };
  for (const f of arquivosRecentes(raiz, '.jsonl', desde)) {
    let cwd = '', ult = null, ts = null;
    lerLinhasJson(f, o => { const p = o.payload || {}; if (o.type === 'session_meta') { cwd = p.cwd || ''; ts = Date.parse(p.timestamp || o.timestamp || ''); }
      if (p.type === 'token_count' && p.info && p.info.total_token_usage) ult = p.info.total_token_usage; });
    if (!ult || !daFabrica(cwd)) continue; if (!ts) { try { ts = fs.statSync(f).mtimeMs; } catch {} }
    if (!(ts >= desde)) continue;
    const ent = (ult.input_tokens || 0) - (ult.cached_input_tokens || 0), sai = (ult.output_tokens || 0), cl = ult.cached_input_tokens || 0;
    t.n++; t.ent += ent; t.sai += sai; t.cacheLe += cl;
    const k = new Date(ts).toLocaleDateString('sv-SE'); const x = dia[k] || (dia[k] = { d: k, n: 0, ent: 0, sai: 0 }); x.n++; x.ent += ent + cl; x.sai += sai;
  }
  return { ok: true, total: t, porDia: Object.values(dia).sort((a, b) => a.d.localeCompare(b.d)) };
}
function consumo(dias) {
  dias = Math.max(1, Math.min(180, +dias || 30)); const chave = String(dias);
  if (cacheConsumo.chave === chave && Date.now() - cacheConsumo.em < 60000) return cacheConsumo.dados;
  const t0 = Date.now(); const dados = { dias, freellm: consumoFreeLlm(dias), claude: consumoClaude(dias), codex: consumoCodex(dias), gemini: { ok: false, erro: 'O Gemini CLI não guarda o uso de tokens no computador.' } };
  dados.ms = Date.now() - t0; cacheConsumo = { chave, em: Date.now(), dados }; return dados;
}

// ----- modelos das CLIs (Claude Code, Codex, Gemini): sugestoes e teste rapido -----
const SUGEST_MODELOS = { claude: ['sonnet', 'opus', 'haiku'], codex: [], gemini: ['gemini-3.1-pro', 'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'] };
function modelosDaCli(f) {
  const HOME = process.env.USERPROFILE || process.env.HOME || ''; const out = new Set(SUGEST_MODELOS[f] || []);
  for (const a of lerAgentes()) if (a.ferramenta === f && a.modelo) out.add(a.modelo);
  const c = lerCampos(); if (f === 'claude' && c.ClaudeModelo) out.add(c.ClaudeModelo); if (f === 'codex' && c.CodexModelo) out.add(c.CodexModelo);
  if (f === 'codex') {
    try { const t = fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'config.toml'), 'utf8'); const m = t.match(/^\s*model\s*=\s*"([^"]+)"/m); if (m) out.add(m[1]); } catch {}
    try { const j = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME || path.join(HOME, '.codex'), 'models_cache.json'), 'utf8')); const pega = o => { if (Array.isArray(o)) o.forEach(pega); else if (o && typeof o === 'object') { for (const k of ['slug', 'id', 'model']) if (typeof o[k] === 'string' && /^[\w.\-:]{2,60}$/.test(o[k])) out.add(o[k]); Object.values(o).forEach(v => typeof v === 'object' && pega(v)); } }; pega(j); } catch {}
  }
  if (f === 'gemini') { try { const j = JSON.parse(fs.readFileSync(path.join(HOME, '.gemini', 'settings.json'), 'utf8')); const m = (j.model && (j.model.name || j.model)) || j.selectedModel; if (typeof m === 'string') out.add(m); } catch {} }
  return [...out].filter(x => /^[\w.\-:\/\[\]]{1,80}$/.test(x));
}
function testarModeloCli(f, modelo) {
  return new Promise(ok => {
    if (!['claude', 'codex', 'gemini'].includes(f)) return ok({ estado: 'erro', msg: 'Ferramenta sem teste.' });
    if (modelo && !/^[\w.\-:\/\[\]]{1,80}$/.test(modelo)) return ok({ estado: 'erro', msg: 'Nome de modelo inválido.' });
    const pedido = 'Responda apenas: OK';
    const env = { ...process.env };
    let linha;
    if (f === 'claude') { if (!lerCampos().ClaudeViaFreeLLM) for (const v of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL']) delete env[v]; linha = `claude -p${modelo ? ' --model ' + modelo : ''}`; }
    else if (f === 'codex') linha = `codex exec --skip-git-repo-check${modelo ? ' -m ' + modelo : ''}${lerCampos().CodexViaFreeLLM ? '' : ' -c model_provider="openai"'} -`;
    else { env.GEMINI_CLI_TRUST_WORKSPACE = 'true'; linha = `gemini${modelo ? ' -m ' + modelo : ''} -p "Siga a entrada padrao."`; }
    const t0 = Date.now(); let saida = '', fim = false;
    const c = spawn('cmd.exe', ['/d', '/s', '/c', '"' + linha + '"'], { cwd: REPO, env, windowsHide: true, windowsVerbatimArguments: true });
    const acabar = (codigo) => { if (fim) return; fim = true; clearTimeout(tm);
      const ms = Date.now() - t0, t = saida.replace(/\x1b\[[0-9;]*m/g, '').trim(), ult = t.split(/\r?\n/).filter(Boolean).slice(-3).join(' ').slice(0, 220);
      if (codigo === 'tempo') return ok({ estado: 'sem_resposta', ms, msg: 'Não respondeu em 2 minutos.' });
      if (/quota|rate.?limit|usage limit|limite de uso|resource_exhausted|\b429\b|out of (credits|usage)|hit your .{0,20}limit|resets? \d/i.test(t)) return ok({ estado: 'limite', ms, msg: 'Sem cota agora: ' + ult });
      if (/not.?found|does not exist|unknown model|invalid model|not supported|model_not_found|no such model|isn't available|is not available/i.test(t)) return ok({ estado: 'erro', ms, msg: 'Modelo não existe ou não está liberado na sua conta: ' + ult });
      if (/not recognized|nao e reconhecido|n.o .{0,5}reconhecido/i.test(t)) return ok({ estado: 'erro', ms, msg: 'Programa não encontrado no computador.' });
      if (/login|log in|authenticate|unauthori|not logged/i.test(t) && codigo !== 0) return ok({ estado: 'erro', ms, msg: 'Precisa entrar na conta pelo terminal: ' + ult });
      if (codigo === 0 && /\bOK\b/i.test(t)) return ok({ estado: 'ok', ms, msg: 'Respondeu.' });
      return ok({ estado: 'erro', ms, msg: ult || ('Saiu com código ' + codigo) });
    };
    const tm = setTimeout(() => { try { execFile('taskkill', ['/pid', String(c.pid), '/t', '/f'], { windowsHide: true }, () => {}); } catch {} acabar('tempo'); }, 120000);
    c.stdout.on('data', d => { saida += d; if (saida.length > 2e5) saida = saida.slice(-1e5); }); c.stderr.on('data', d => { saida += d; });
    c.on('error', e => { saida += e.message; acabar(1); }); c.on('close', code => acabar(code));
    c.stdin.end(pedido + '\n');
  });
}
// ----- FreeLLMAPI: lista modelos e testa se aceitam ferramentas (tool-calling) -----
// Chave do FreeLLMAPI: a mesma que o app gravou para o OpenCode. Usada so aqui dentro; nunca vai para a tela.
function chaveFreeLlm() {
  const HOME = process.env.USERPROFILE || process.env.HOME || '';
  for (const f of [path.join(HOME, '.local', 'share', 'opencode', 'auth.json'), path.join(AUTO, 'opencode-data', 'opencode', 'auth.json')]) {
    try { const a = JSON.parse(fs.readFileSync(f, 'utf8')); for (const [k, v] of Object.entries(a)) if (/freellm/i.test(k) && v && v.key) return String(v.key); } catch {}
  }
  return null;
}
function chamarFreeLlm(metodo, caminho, corpoObj, ms) {
  const url = lerCampos().FreeLlmUrl || 'http://127.0.0.1:31415'; const chave = chaveFreeLlm();
  return new Promise(ok => {
    let u; try { u = new URL(url + caminho); } catch { return ok({ erro: 'endereço inválido' }); }
    const dados = corpoObj ? JSON.stringify(corpoObj) : null;
    const r = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: metodo, timeout: ms || 20000, headers: Object.assign(dados ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(dados) } : {}, chave ? { Authorization: 'Bearer ' + chave } : {}) }, (res) => {
      let d = ''; res.on('data', c => { d += c; if (d.length > 2e6) res.destroy(); });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch {} ok({ status: res.statusCode, json: j, texto: d.slice(0, 600) }); });
    });
    r.on('timeout', () => { r.destroy(); ok({ erro: 'sem resposta' }); }); r.on('error', e => ok({ erro: 'fora do ar' }));
    if (dados) r.write(dados); r.end();
  });
}
async function listarModelosFreeLlm() {
  const r = await chamarFreeLlm('GET', '/v1/models', null, 4000);
  if (r.erro || !r.json) return { noAr: false, modelos: [] };
  if (r.status === 401) return { noAr: true, modelos: [], erro: chaveFreeLlm() ? 'O FreeLLMAPI recusou a chave do OpenCode.' : 'Não achei a chave do FreeLLMAPI no OpenCode.' };
  const ft = modelosComFerramentas();
  const norm = x => String(x || '').toLowerCase().replace(/^.*\//, '').replace(/[^a-z0-9]/g, '');
  const comF = ft ? new Set(ft.flatMap(m => [norm(m.model_id), norm(m.display_name)])) : null;
  const modelos = (r.json.data || []).map(m => m.id).filter(Boolean);
  return { noAr: true, modelos, ferramentas: comF ? modelos.filter(m => m === 'auto' ? false : comF.has(norm(m))) : null };
}
async function testarModeloFreeLlm(modelo) {
  const t0 = Date.now();
  const r = await chamarFreeLlm('POST', '/v1/chat/completions', {
    model: modelo, max_tokens: 64, tool_choice: 'auto',
    messages: [{ role: 'user', content: 'Chame a ferramenta ping com ok=true. Nao escreva texto.' }],
    tools: [{ type: 'function', function: { name: 'ping', description: 'Responde ok.', parameters: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] } } }]
  }, 45000);
  const ms = Date.now() - t0;
  if (r.erro) return { modelo, estado: r.erro === 'fora do ar' ? 'fora' : 'sem_resposta', ms, msg: r.erro === 'fora do ar' ? 'FreeLLMAPI fora do ar.' : 'Demorou demais para responder.' };
  const txt = (r.json && (r.json.error && (r.json.error.message || r.json.error)) || r.texto || '').toString();
  if (r.status === 200 && r.json && r.json.choices && r.json.choices[0] && r.json.choices[0].message && Array.isArray(r.json.choices[0].message.tool_calls) && r.json.choices[0].message.tool_calls.length) return { modelo, estado: 'ok', ms, msg: 'Aceita ferramentas.' };
  if (r.status === 401 || /invalid api key|unauthori/i.test(txt)) return { modelo, estado: 'erro', ms, msg: chaveFreeLlm() ? 'O FreeLLMAPI recusou a chave do OpenCode. Abra o FreeLLMAPI e configure o OpenCode de novo por ele.' : 'Não achei a chave do FreeLLMAPI no OpenCode. Abra o FreeLLMAPI e use a opção de configurar o OpenCode.' };
  if (r.status === 429 || /rate.?limit|cooldown|quota|exhausted/i.test(txt)) return { modelo, estado: 'limite', ms, msg: 'No limite agora: ' + txt.slice(0, 110) };
  if (r.status === 200) return { modelo, estado: 'sem_ferramentas', ms, msg: 'Respondeu, mas não usou ferramentas.' };
  if (/tool/i.test(txt)) return { modelo, estado: 'sem_ferramentas', ms, msg: 'Não aceita ferramentas.' };
  return { modelo, estado: 'erro', ms, msg: txt.slice(0, 160) || ('HTTP ' + r.status) };
}
// ----- arquivos .md editaveis, para a arvore -----
function arvore() {
  const out = ['aprendizados.md', 'CLAUDE.md', 'AGENTS.md', 'README.md'].filter(f => fs.existsSync(path.join(REPO, f)));
  const andar = (rel, prof) => {
    if (prof > 5 || out.length > 2000) return;
    let ents = []; try { ents = fs.readdirSync(path.join(REPO, rel), { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of ents) { if (e.name.startsWith('.')) continue; const r = rel + '/' + e.name; if (e.isDirectory()) andar(r, prof + 1); else if (/\.md$/i.test(e.name)) out.push(r); }
  };
  for (const d of EDITAVEIS) andar(d, 1);
  return out;
}
// ----- conversa da tela Comandos (log de comandos de hoje) -----
function conversa() {
  const nomes = {}; for (const a of lerAgentes()) nomes[a.id] = a.nome;
  const hoje = new Date().toLocaleDateString('sv-SE');
  const linhas = (ler(path.join(LOGS, `${hoje}-comando.log`)) || '').split(/\r?\n/);
  const itens = []; let atual = null, modo = null;
  for (const l of linhas) {
    const m = l.match(/^\[(\d\d:\d\d):\d\d\] ?(.*)$/);
    if (!m) { if (modo === 'resp' && atual) atual.resposta += l + '\n'; continue; }
    const msg = m[2]; let x;
    if ((x = msg.match(/^=== COMANDO para (\S+) ===/))) { atual = { agente: x[1], nome: nomes[x[1]] || x[1], hora: m[1], pedido: '', resposta: '', ok: null, fim: null }; itens.push(atual); modo = null; continue; }
    if (!atual) continue;
    if ((x = msg.match(/^PEDIDO: (.*)$/))) { atual.pedido = x[1]; continue; }
    if ((x = msg.match(/^=== RESPOSTA \(.*ok=(\w+)\) ===/))) { atual.ok = /true/i.test(x[1]); modo = 'resp'; continue; }
    if (/^Fim \(comando\)/.test(msg)) { modo = null; atual.fim = m[1]; if (atual.ok === null) atual.ok = false; continue; }
    if (modo === 'resp') { atual.resposta += msg + '\n'; continue; }
    if (/^(Agente '|Construtores so|Sem texto|ERRO)/.test(msg)) { atual.ok = false; atual.resposta += msg + '\n'; }
  }
  for (const it of itens) {
    it.resposta = it.resposta.replace(/__EXIT__=-?\d+/g, '').trim().slice(-6000);
    if (!it.pedido) { const c = comandos.find(c => c.agente === it.agente && new Date(c.inicio).toTimeString().slice(0, 5) === it.hora); if (c) it.pedido = c.texto.slice(0, 600); }
  }
  // enviados agora que ainda nao apareceram no log
  const pend = comandos.filter(c => !c.fim && !itens.some(i => i.pedido && c.texto.startsWith(i.pedido.replace(/\.\.\.$/, '').slice(0, 40))))
    .map(c => ({ agente: c.agente, nome: nomes[c.agente] || c.agente, hora: new Date(c.inicio).toTimeString().slice(0, 5), pedido: c.texto.slice(0, 600), resposta: '', ok: null, fim: null, fila: true }));
  return itens.slice(-30).concat(pend);
}

// Execucao em andamento: a iniciada pelo painel ou a da Agenda do Windows (vista pelo fabrica.lock)
function execucaoAtual() {
  if (execucao) return { etapa: execucao.etapa, inicio: execucao.inicio, externo: false };
  try {
    const st = fs.statSync(TRAVA);
    if (Date.now() - st.mtimeMs > 8 * 3600e3) return null;
    const [etapa, quando] = (ler(TRAVA) || '').trim().split(/\s+/);
    if (!['manha', 'construcao', 'semanal'].includes(etapa)) return null;
    return { etapa, inicio: quando ? new Date(quando).toISOString() : st.mtime.toISOString(), externo: true };
  } catch { return null; }
}

// Descobre qual agente esta trabalhando agora pela ultima linha ">> nome" do log em andamento
function agenteAtivo() {
  const ex = execucaoAtual(); if (!ex) return null;
  const f = path.join(LOGS, `${new Date().toLocaleDateString('sv-SE')}-${ex.etapa}.log`);
  const t = ler(f) || '';
  const linhas = t.split(/\r?\n/);
  let ag = null, etapa = null, filtro = null;
  for (const l of linhas) {
    let m = l.match(/\] >> (\w+) :/); if (m) ag = m[1];
    m = l.match(/ETAPA (\d)/); if (m) etapa = +m[1];
    m = l.match(/motor\.md = .*?(\d{8}-\d{2}-[a-z0-9-]+)/); if (m) filtro = m[1];
    if (/----- saida (\w+)/.test(l)) ag = null;
  }
  return { agente: ag, etapa, filtro, ultima: linhas.filter(x => x.trim()).slice(-1)[0] || '' };
}

// Transforma os logs em execucoes (estilo GitHub Actions / Vercel): etapas, duracao e resultado
function execucoes(lim = 30) {
  const ROTULO = {}; for (const a of lerAgentes()) ROTULO[a.id.replace(/[^A-Za-z0-9]/g, '')] = a.nome;
  let arqs = []; try { arqs = fs.readdirSync(LOGS).filter(f => /^\d{4}-\d{2}-\d{2}-(manha|construcao|semanal|teste|publicar|qr|qa)\.log$/.test(f)).sort().reverse().slice(0, lim); } catch {}
  const runs = [];
  for (const a of arqs) {
    const data = a.slice(0, 10), etapa = a.slice(11, -4);
    const linhas = (ler(path.join(LOGS, a)) || '').split(/\r?\n/);
    let run = null, passo = null, dentroSaida = false;
    const fecharPasso = (hora) => { if (passo) { passo.fim = hora; passo = null; } };
    for (let i = 0; i < linhas.length; i++) {
      const l = linhas[i];
      if (l.startsWith('----- saida')) { dentroSaida = true; continue; }
      if (dentroSaida) { if (l === '-----') dentroSaida = false; else if (passo) passo.saida.push(l); continue; }
      const m = l.match(/^\[(\d\d:\d\d:\d\d)\] (.*)$/); if (!m) continue;
      const [, hora, msg] = m;
      if (/^=== (TESTE|MANHA|CONSTRUCAO|SEMANAL|PUBLICAR|QR|QA)/.test(msg)) { run = { id: `${a}#${runs.length}`, data, etapa, inicio: hora, fim: null, resultado: 'rodando', passos: [], avisos: [], log: a }; runs.push(run); continue; }
      if (!run) continue;
      let ag = msg.match(/^>> (\w+) :/);
      if (ag) { fecharPasso(hora); passo = { agente: ag[1], nome: ROTULO[ag[1]] || ag[1], inicio: hora, fim: null, titulo: '', saida: [], resultado: 'ok' }; run.passos.push(passo); continue; }
      if (/^motor\.md = (Construtor \w)/.test(msg) && passo === null) { /* proximo passo ganha o filtro */ }
      const f = msg.match(/(\d{8}-\d{2}-[a-z0-9-]+)/);
      if (f && run.passos.length) { const ult = run.passos[run.passos.length - 1]; if (!ult.filtro) ult.filtro = f[1]; }
      if (/respondeu ok=False|nao devolveu|TRAVADO|!!|ERRO/i.test(msg) && run.passos.length) run.passos[run.passos.length - 1].resultado = 'falha';
      if (/sem tokens/i.test(msg) && run.passos.length) run.passos[run.passos.length - 1].resultado = 'sem_tokens';
      if (/^AVISO:/.test(msg)) run.avisos.push({ hora, texto: msg.replace(/^AVISO:\s*/, '') });
      if (/^ERRO:/.test(msg)) { run.avisos.push({ hora, texto: msg }); run.resultado = 'erro'; }
      if (/^Fim \(/.test(msg)) { fecharPasso(hora); run.fim = hora; if (run.resultado === 'rodando') run.resultado = run.avisos.some(x => /parado|sem tokens|erro/i.test(x.texto)) ? 'parado' : 'ok'; }
    }
  }
  for (const r of runs) for (const p of r.passos) { p.saida = p.saida.filter(x => x.trim()).slice(-60).join('\n'); }
  // A execucao em andamento continua "rodando"; as antigas sem "Fim" foram interrompidas
  const exA = execucaoAtual();
  for (const r of runs) if (r.resultado === 'rodando' && !(exA && r.etapa === exA.etapa && r.data === new Date().toLocaleDateString('sv-SE'))) {
    r.resultado = 'interrompido';
    const up = r.passos[r.passos.length - 1];
    r.avisos.push({ hora: (up && up.fim) || r.inicio, texto: up ? `${r.etapa === 'construcao' ? 'A construção' : 'A execução'} parou sem terminar, durante o passo de ${up.nome}. Nenhum resultado foi registrado. Veja a saída do agente em Agentes e rode de novo.` : 'A execução parou antes de começar o primeiro passo. Rode de novo.' });
  }
  return runs.sort((x, y) => (y.data + y.inicio).localeCompare(x.data + x.inicio));
}

function tarefasAgenda() {
  return new Promise((ok) => {
    execFile('schtasks', ['/query', '/fo', 'csv', '/nh'], { windowsHide: true, encoding: 'latin1' }, (err, out) => {
      const res = {};
      for (const [k, nome] of Object.entries(TAREFAS)) {
        const linha = (out || '').split(/\r?\n/).find(l => l.includes(nome));
        if (!linha) { res[k] = { existe: false }; continue; }
        const c = linha.split('","').map(x => x.replace(/"/g, ''));
        res[k] = { existe: true, proxima: c[1] || '', estado: c[2] || '', ativa: !/desabilit|disabled/i.test(c[2] || '') };
      }
      ok(res);
    });
  });
}

// detached: a execucao continua mesmo se o painel for fechado ou atualizado
// Inicia o fabrica.ps1 fora do painel. No Windows atual, o PowerShell iniciado "destacado" pelo Node
// sai na hora sem rodar nada; por isso o processo e criado pelo WMI (Win32_Process.Create), com console
// escondido: continua rodando se o painel fechar e grava erros de inicio em logs/<data>-powershell.log.
const { EventEmitter } = require('events');
const aspas = (x) => "'" + String(x).replace(/'/g, "''") + "'";
function rodar(etapa, extra = []) {
  const ev = new EventEmitter(); ev.pid = null;
  const dia = new Date().toLocaleDateString('sv-SE');
  const logPs = path.join(LOGS, `${dia}-powershell.log`);
  try { fs.mkdirSync(LOGS, { recursive: true }); fs.appendFileSync(logPs, `\n[${new Date().toLocaleTimeString('pt-BR')}] >>> ${etapa} ${extra.join(' ')}\n`); } catch {}
  const args = extra.map(x => /^-[A-Za-z]+$/.test(x) ? x : aspas(x)).join(' ');
  const interno = `& ${aspas(FABRICA)} -Etapa ${etapa} ${args} 2>&1 | Out-File -FilePath ${aspas(logPs)} -Append -Encoding UTF8`;
  const linha = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "${interno}"`;
  const lancador = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${aspas(linha)}; CurrentDirectory = ${aspas(REPO)}; ProcessStartupInformation = $si }
"$($r.ReturnValue) $($r.ProcessId)"`;
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(lancador, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 60000 }, (err, out, e2) => {
      const m = String(out || '').match(/(\d+)\s+(\d+)/);
      if (err || !m || m[1] !== '0') { const msg = (err && err.message) || String(e2 || out || '').trim() || 'sem resposta'; logPainel(`Nao consegui iniciar ${etapa}:`, msg); ev.emit('error', new Error(msg)); ev.emit('exit', null); return; }
      ev.pid = +m[2]; logPainel(`${etapa} iniciado (processo ${ev.pid})`);
      const t = setInterval(() => { try { process.kill(ev.pid, 0); } catch (e) { if (e && e.code === 'EPERM') return; clearInterval(t); logPainel(`${etapa} terminou`); ev.emit('exit', null); } }, 2000);
    });
  ev.on('error', () => {});
  return ev;
}
// Motor do Effect House: quem ocupou, desde quando e se ficou preso
function motorInfo() {
  const texto = (ler(MOTOR) || '').trim();
  const livre = !texto || /^LIVRE/i.test(texto);
  const m = texto.match(/(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})\s*$/);
  const desde = m ? new Date(`${m[1]}T${m[2]}:00`) : null;
  const L = lerCampos();
  const limiteMin = /\bQR\b/.test(texto) ? 25 : (L.TimeoutConstrucaoMin || 30) + 15;
  const minutos = desde ? (Date.now() - desde.getTime()) / 60000 : null;
  const painelOcupado = !!execucaoAtual() || gerandoQR.size > 0 || publicando.size > 0;
  // passou do tempo maximo: o processo dono ja teria liberado (o Rodar tem timeout), entao ele morreu
  const travado = !livre && !painelOcupado && minutos !== null && minutos > limiteMin;
  return { texto, livre, desde: desde ? desde.toISOString() : null, minutos: minutos === null ? null : Math.round(minutos), limiteMin, travado, painelOcupado };
}

function caminhoSeguro(rel) {
  const abs = path.resolve(REPO, rel || '');
  const relNorm = path.relative(REPO, abs);
  if (relNorm.startsWith('..') || path.isAbsolute(relNorm)) return null;
  if (!abs.toLowerCase().endsWith('.md')) return null;
  const RAIZ = ['aprendizados.md', 'CLAUDE.md', 'AGENTS.md', 'README.md'];
  if (!relNorm.includes(path.sep) && !relNorm.includes('/')) return RAIZ.includes(relNorm) ? abs : null;
  if (!EDITAVEIS.includes(relNorm.split(/[\\/]/)[0])) return null;
  return abs;
}

function json(res, cod, obj) { res.writeHead(cod, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); }
function corpo(req) { return new Promise(ok => { let d = ''; req.on('data', c => { d += c; if (d.length > 2e6) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch { ok({}); } }); }); }

// ======================= tempo real (SSE) =======================
// O painel recebe "mudou" quando logs, fila, fichas, agentes ou motor mudam: sem esperar o proximo ciclo.
const clientesSSE = new Set();
let pendentesSSE = new Set(), timerSSE = null;
function avisarMudanca(origem) {
  pendentesSSE.add(origem);
  if (timerSSE) return;
  timerSSE = setTimeout(() => {
    const dados = JSON.stringify({ origem: [...pendentesSSE] }); pendentesSSE = new Set(); timerSSE = null;
    for (const r of clientesSSE) { try { r.write(`event: mudou\ndata: ${dados}\n\n`); } catch {} }
    estadoBandeja();
  }, 250);
}
function vigiar(dir, origem, recursivo = false, filtro = null) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.watch(dir, { recursive: recursivo }, (_, nome) => {
      if (!nome || /\.tmp$|\.bak$|opencode-/.test(nome) || (filtro && !filtro(String(nome)))) return;
      if (origem === 'logs') for (const r of clientesSSE) { try { r.write(`event: log\ndata: ${JSON.stringify({ nome: path.basename(String(nome)) })}\n\n`); } catch {} }
      avisarMudanca(origem);
    }).on('error', () => {});
  } catch {}
}
function iniciarVigias() {
  vigiar(LOGS, 'logs', false, n => n.endsWith('.log'));
  vigiar(path.join(REPO, 'pipeline'), 'pipeline', true, n => /\.md$/.test(n));
  vigiar(path.join(REPO, 'filtros'), 'filtros', true, n => /ficha\.md$|qr.*\.(png|jpe?g)$/i.test(n));
  vigiar(AUTO, 'automacao', false, n => /^(agentes\.json|config\.ps1|fabrica\.lock)$/.test(n));
  vigiar(path.join(AUTO, 'estado'), 'estado');
  setInterval(() => { for (const r of clientesSSE) { try { r.write(': ping\n\n'); } catch {} } }, 25000);
}

// ======================= filtros: criar, ordenar, pausar, agir =======================
const RE_ID = /^\d{8}-\d{2}-[a-z0-9-]+$/;
const ESTADO = path.join(AUTO, 'estado');
const ARQ_PRIO = path.join(ESTADO, 'prioridades.json');
const ARQ_PAUSA = path.join(ESTADO, 'pausados.json');
const FLAG_FILA = path.join(ESTADO, 'fila-pausada');
const lerLista = f => { const j = lerJson(f, []); return Array.isArray(j) ? j.filter(x => RE_ID.test(x)) : []; };
const slug = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'filtro';
function proximoId(nome) {
  const d = new Date(); const dia = d.toLocaleDateString('sv-SE').replace(/-/g, '');
  const usados = new Set();
  const olhar = (dir, re) => { try { for (const n of fs.readdirSync(dir)) { const m = n.match(re); if (m) usados.add(+m[1]); } } catch {} };
  olhar(path.join(REPO, 'filtros'), new RegExp(`^${dia}-(\\d{2})-`));
  olhar(path.join(REPO, 'pipeline', 'briefings'), new RegExp(`^${dia}-(\\d{2})-`));
  try { for (const a of fs.readdirSync(path.join(REPO, 'pipeline', 'lotes'))) for (const m of (ler(path.join(REPO, 'pipeline', 'lotes', a)) || '').matchAll(new RegExp(`${dia}-(\\d{2})-`, 'g'))) usados.add(+m[1]); } catch {}
  let n = 1; while (usados.has(n)) n++;
  return `${dia}-${String(n).padStart(2, '0')}-${slug(nome)}`;
}
function criarFiltro(b) {
  const nome = String(b.nome || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9 '&!.,:-]{1,39}$/.test(nome)) return { erro: 'Nome público em inglês, de 2 a 40 caracteres (letras, números e espaço).' };
  const conceito = String(b.conceito || '').trim().slice(0, 3000);
  if (conceito.length < 10) return { erro: 'Descreva o conceito em pelo menos uma frase.' };
  const palavras = (Array.isArray(b.palavras) ? b.palavras : []).map(x => String(x).trim().slice(0, 30)).filter(Boolean).slice(0, 12);
  const interacao = String(b.interacao || '').trim().slice(0, 40), template = String(b.template || '').trim().slice(0, 60);
  const id = proximoId(nome), hoje = new Date().toLocaleDateString('sv-SE');
  const modelo = ler(path.join(REPO, 'pipeline', '_template-briefing.md'));
  const cab = `# Briefing ${id} - ${nome}\n\n- Criado pelo usuario no painel em ${new Date().toLocaleString('pt-BR')}\n- Nome publico (ingles): ${nome}\n- Interacao: ${interacao || 'a definir'}\n- Template base: ${template || 'a definir'}\n- Palavras-chave: ${palavras.join(', ') || 'a definir'}\n\n## Experiencia proposta\n\n${conceito}\n`;
  const corpo = modelo ? `${cab}\n---\n\n<!-- Complete as secoes abaixo (o Construtor le este arquivo) -->\n\n${modelo.replace(/^#[^\n]*\n/, '')}` : cab;
  escreverAtomico(path.join(REPO, 'pipeline', 'briefings', `${id}.md`), corpo);
  const lote = path.join(REPO, 'pipeline', 'lotes', `${hoje}-manual.md`);
  const atual = ler(lote);
  const n = atual ? (atual.match(/^\s*\d+\./gm) || []).length + 1 : 1;
  escreverAtomico(lote, `${atual ? atual.replace(/\s*$/, '\n') : `# Lote manual ${hoje}\n\nFiltros criados no painel. A Construcao pega na ordem da fila.\n\n`}${n}. ${id} - ${nome}\n`);
  if (b.prioridade === 'topo') gravarJson(ARQ_PRIO, [id, ...lerLista(ARQ_PRIO).filter(x => x !== id)]);
  return { id };
}
function detalheFiltro(id) {
  const it = fila().find(x => x.id === id);
  if (!it) return null;
  const historico = [];
  for (const r of execucoes()) for (const p of r.passos) if (p.filtro === id) historico.push({ data: r.data, etapa: r.etapa, inicio: p.inicio, fim: p.fim, agente: p.nome, resultado: p.resultado, log: r.log });
  return { ...it, briefing: ler(path.join(REPO, 'pipeline', 'briefings', id + '.md')), ficha: ler(path.join(REPO, 'filtros', id, 'ficha.md')),
           pastaExiste: fs.existsSync(path.join(REPO, 'filtros', id)), historico: historico.slice(0, 30) };
}
function abrirNoWindows(onde, alvo) {
  if (onde === 'vscode') return spawn('cmd.exe', ['/c', 'code', alvo], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
  spawn('explorer.exe', [alvo], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// ======================= agentes: ultima execucao e versoes =======================
function ultimaDoAgente(id) {
  const tag = String(id).replace(/[^A-Za-z0-9]/g, '');
  let prompts = []; try { prompts = fs.readdirSync(TMP).filter(n => n.startsWith(tag + '-') && n.endsWith('-prompt.txt')).map(n => ({ n, t: fs.statSync(path.join(TMP, n)).mtimeMs })).sort((a, b) => b.t - a.t); } catch {}
  const saidaF = path.join(TMP, tag + '-saida.txt');
  let saidaT = null; try { saidaT = fs.statSync(saidaF).mtimeMs; } catch {}
  const corta = t => t && t.length > 6000 ? '…' + t.slice(-6000) : t;
  return { prompt: prompts[0] ? corta(ler(path.join(TMP, prompts[0].n))) : null, promptEm: prompts[0] ? new Date(prompts[0].t).toISOString() : null,
           saida: corta((ler(saidaF) || '').replace(/__EXIT__=-?\d+/g, '').trim()) || null, saidaEm: saidaT ? new Date(saidaT).toISOString() : null };
}
function backups() {
  let l = []; try { l = fs.readdirSync(BACKUPS); } catch {}
  return l.map(n => {
    const m = n.match(/^(.*)\.(\d{13})\.bak$/); if (!m) return null;
    const original = NA_AUTOMACAO.includes(m[1]) ? 'automacao/' + m[1] : m[1].replace(/__/g, '/');
    let tam = 0; try { tam = fs.statSync(path.join(BACKUPS, n)).size; } catch {}
    const tipo = /agentes\.json$/.test(original) ? 'agentes' : /config\.ps1$/.test(original) ? 'config' : /ficha\.md$/.test(original) ? 'fichas' : /briefings\//.test(original) ? 'briefings' : 'outros';
    return { arquivo: n, original, quando: new Date(+m[2]).toISOString(), tamanho: tam, tipo };
  }).filter(Boolean).sort((a, b) => b.quando.localeCompare(a.quando)).slice(0, 400);
}
function caminhoOriginal(original) {
  if (original === 'automacao/agentes.json') return ARQ_AGENTES;
  if (original === 'automacao/config.ps1') return path.join(AUTO, 'config.ps1');
  return caminhoSeguro(original);
}
function versoesAgente(id) {
  return backups().filter(b => b.tipo === 'agentes').slice(0, 25).map(b => {
    const j = lerJson(path.join(BACKUPS, b.arquivo), null); const a = j && Array.isArray(j.agentes) ? j.agentes.find(x => x.id === id) : null;
    return a ? { arquivo: b.arquivo, quando: b.quando, agente: a } : null;
  }).filter(Boolean);
}

// ======================= agenda: horario das rotinas =======================
let agendaCache = { t: 0, v: null };
function agendaDetalhe(forcar) {
  if (!forcar && agendaCache.v && Date.now() - agendaCache.t < 60000) return Promise.resolve(agendaCache.v);
  const nomes = Object.entries(TAREFAS).map(([k, n]) => `'${k}|${n}'`).join(',');
  const cmd = `$r=@{}; foreach($p in @(${nomes})){ $k,$n=$p.Split('|'); $t=Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; if($t){ $g=$t.Triggers | Select-Object -First 1; $d=@(); if($g.DaysOfWeek){ $d=[int]$g.DaysOfWeek }; $r[$k]=@{ existe=$true; estado=[string]$t.State; inicio=[string]$g.StartBoundary; dias=$d } } else { $r[$k]=@{ existe=$false } } }; $r | ConvertTo-Json -Compress -Depth 4`;
  return new Promise(ok => execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 20000 }, (err, out) => {
    let v = {}; try { v = JSON.parse(out); } catch {}
    for (const k of Object.keys(v)) { const m = String(v[k].inicio || '').match(/T(\d\d:\d\d)/); v[k].hora = m ? m[1] : null; }
    agendaCache = { t: Date.now(), v }; ok(v);
  }));
}
function mudarHorario(tarefa, hora) {
  const nome = TAREFAS[tarefa];
  const [h, m] = hora.split(':').map(Number);
  const cmd = `$t=Get-ScheduledTask -TaskName '${nome}'; $g=$t.Triggers[0]; $g.StartBoundary=([datetime]::Today.AddHours(${h}).AddMinutes(${m})).ToString('s'); Set-ScheduledTask -TaskName '${nome}' -Trigger $g | Out-Null; 'ok'`;
  return new Promise(ok => execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true, timeout: 20000 }, (err, out, e2) => ok(err || !/ok/.test(out) ? (e2 || String(err)).trim().split('\n')[0] : null)));
}

// ======================= bandeja do Windows e notificacoes =======================
let bandeja = null, ultimoEstadoBandeja = '', passVistos = null, ultimaExec = null;
const SCRIPT_BANDEJA = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$exe = $env:FABRICA_EXE
$base = $null; try { $base = [System.Drawing.Icon]::ExtractAssociatedIcon($exe) } catch {}
if (-not $base) { $base = [System.Drawing.SystemIcons]::Application }
function Icone($cor, $ponto) {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp); $g.SmoothingMode = 'AntiAlias'
  $g.DrawIcon((New-Object System.Drawing.Icon($base, 32, 32)), (New-Object System.Drawing.Rectangle 0, 0, 32, 32))
  if ($ponto) { $b = New-Object System.Drawing.SolidBrush ([System.Drawing.ColorTranslator]::FromHtml($cor)); $g.FillEllipse([System.Drawing.Brushes]::White, 17, 17, 15, 15); $g.FillEllipse($b, 19, 19, 11, 11) }
  $g.Dispose(); return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$cores = @{ rodando = '#3B5BFF'; parada = '#1F9D6B'; erro = '#D6453D'; pausada = '#C98A0B' }
$ic = @{}; foreach ($k in $cores.Keys) { $ic[$k] = Icone $cores[$k] $true }; $ic['nada'] = Icone '#000' $false
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = $ic['parada']; $n.Text = 'Fabrica'; $n.Visible = $true
function Diz($s) { [Console]::Out.WriteLine($s); [Console]::Out.Flush() }
$m = New-Object System.Windows.Forms.ContextMenuStrip
$cab = $m.Items.Add('Fabrica'); $cab.Enabled = $false
[void]$m.Items.Add('-')
foreach ($par in @(@('Abrir painel','abrir'), @('Rodar ciclo agora','rodar'), @('Pausar fila','pausar'), @('-',''), @('Abrir pasta de logs','logs'), @('-',''), @('Sair','sair'))) {
  if ($par[0] -eq '-') { [void]$m.Items.Add('-'); continue }
  $it = $m.Items.Add($par[0]); $it.Tag = $par[1]; $it.add_Click({ param($s) Diz $s.Tag })
}
$n.ContextMenuStrip = $m
$n.add_MouseClick({ param($s, $e) if ($e.Button -eq 'Left') { Diz 'abrir' } })
$script:alvo = ''
$n.add_BalloonTipClicked({ Diz ('abrir|' + $script:alvo) })
$estado = 'parada'; $pisca = $false
$t = New-Object System.Windows.Forms.Timer; $t.Interval = 150
$leitura = [Console]::In.ReadLineAsync(); $passo = 0
$t.add_Tick({
  if ($leitura.IsCompleted) {
    $l = $leitura.Result
    if ($null -eq $l) { $n.Visible = $false; [System.Windows.Forms.Application]::Exit(); return }
    $p = $l.Split('|')
    if ($p[0] -eq 'estado') { $script:estado = $p[1]; $n.Text = ('Fabrica - ' + $p[2]).Substring(0, [Math]::Min(63, ('Fabrica - ' + $p[2]).Length)); $cab.Text = $p[2]; $m.Items[4].Text = $(if ($p[3] -eq '1') { 'Retomar fila' } else { 'Pausar fila' }); $n.Icon = $ic[$script:estado] }
    elseif ($p[0] -eq 'aviso') { $script:alvo = $p[3]; $n.ShowBalloonTip(8000, $p[1], $p[2], $(if ($p[4] -eq 'erro') { 'Error' } else { 'Info' })) }
    elseif ($p[0] -eq 'fim') { $n.Visible = $false; [System.Windows.Forms.Application]::Exit(); return }
    $script:leitura = [Console]::In.ReadLineAsync()
  }
  if ($script:estado -eq 'rodando') { $script:passo++; if ($script:passo % 4 -eq 0) { $script:pisca = -not $script:pisca; $n.Icon = $(if ($script:pisca) { $ic['nada'] } else { $ic['rodando'] }) } }
})
$t.Start()
[System.Windows.Forms.Application]::Run()
$n.Dispose()
`;
function iniciarBandeja() {
  if (process.platform !== 'win32' || process.argv.includes('--sem-bandeja')) return;
  try {
    fs.mkdirSync(TMP, { recursive: true });
    const f = path.join(TMP, 'bandeja.ps1'); fs.writeFileSync(f, '\uFEFF' + SCRIPT_BANDEJA, 'utf8');
    bandeja = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', f],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, FABRICA_EXE: process.execPath } });
    bandeja.on('error', () => { bandeja = null; });
    bandeja.on('exit', () => { bandeja = null; });
    let buf = '';
    bandeja.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); acaoBandeja(l); } });
    ultimoEstadoBandeja = ''; setTimeout(estadoBandeja, 1500);
  } catch { bandeja = null; }
}
function paraBandeja(linha) { if (bandeja && bandeja.stdin.writable) { try { bandeja.stdin.write(linha.replace(/[\r\n]+/g, ' ') + '\n'); } catch {} } }
function estadoBandeja() {
  const ex = execucaoAtual(); const pausada = fs.existsSync(FLAG_FILA);
  let f = []; try { f = fila(); } catch {}
  const erro = f.some(x => x.status === 'bloqueado' || x.status === 'falhou');
  const [cod, txt] = ex ? ['rodando', `Rodando - ${ROTULO_ETAPA[ex.etapa] || ex.etapa}`] : pausada ? ['pausada', 'Fila pausada'] : erro ? ['erro', 'Parou com erro em um filtro'] : ['parada', 'Parada - motor livre'];
  const linha = `estado|${cod}|${txt}|${pausada ? 1 : 0}`;
  if (linha !== ultimoEstadoBandeja) { ultimoEstadoBandeja = linha; paraBandeja(linha); }
  // notificacoes: filtro novo pronto para teste e fim de execucao
  const prontos = f.filter(x => x.status === 'pass').map(x => x.id);
  if (passVistos === null) passVistos = new Set(prontos);
  for (const id of prontos) if (!passVistos.has(id)) { passVistos.add(id); const x = f.find(y => y.id === id); paraBandeja(`aviso|${x.nome} está pronto para teste|O Coordenador aprovou o QA. Abra no Effect House e escaneie no celular.|filtro:${id}|info`); }
  const chave = ex ? ex.etapa + ex.inicio : null;
  if (ultimaExec && !chave) {
    const r = execucoes().find(x => x.etapa === ultimaExec.etapa && x.data === new Date().toLocaleDateString('sv-SE'));
    const ruim = r && ['erro', 'parado', 'interrompido'].includes(r.resultado);
    paraBandeja(`aviso|${ROTULO_ETAPA[ultimaExec.etapa] || ultimaExec.etapa} ${ruim ? 'parou' : 'terminou'}|${ruim ? (r.avisos.slice(-1)[0]?.texto || 'Veja Execuções no painel.') : 'Veja o resultado em Execuções.'}|execucoes|${ruim ? 'erro' : 'info'}`);
  }
  ultimaExec = ex ? { etapa: ex.etapa, chave } : null;
}
function acaoBandeja(l) {
  const [acao, alvo] = l.split('|');
  if (acao === 'abrir') return abrirJanela(alvo || '');
  if (acao === 'logs') return abrirNoWindows('pasta', LOGS);
  if (acao === 'pausar') { if (fs.existsSync(FLAG_FILA)) { try { fs.unlinkSync(FLAG_FILA); } catch {} } else { fs.mkdirSync(ESTADO, { recursive: true }); fs.writeFileSync(FLAG_FILA, new Date().toISOString()); } return avisarMudanca('estado'); }
  if (acao === 'rodar') { if (!execucaoAtual() && !fs.existsSync(FLAG_FILA)) iniciarEtapa('construcao'); else paraBandeja('aviso|Nada iniciado|' + (fs.existsSync(FLAG_FILA) ? 'A fila está pausada.' : 'Já existe uma execução rodando.') + '||info'); return; }
  if (acao === 'sair') return desligar();
}
// O exe e de console (os agentes so rodam bem assim); a janela preta some logo apos abrir
function esconderConsole() {
  if (process.platform !== 'win32' || !process.pkg || process.argv.includes('--com-console')) return;
  const cmd = "Add-Type -Name W -Namespace C -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern System.IntPtr GetConsoleWindow(); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(System.IntPtr h, int n);'; [C.W]::ShowWindow([C.W]::GetConsoleWindow(), 0) | Out-Null";
  try { spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { stdio: 'ignore' }).on('error', () => {}); } catch {}
}
function desligar() {
  paraBandeja('fim');
  for (const r of clientesSSE) { try { r.end(); } catch {} }
  servidor.close();
  setTimeout(() => process.exit(0), 600);
}
// Sem console (exe com subsistema GUI): o que seria impresso vai para logs/painel.log
const ARQ_LOG_PAINEL = path.join(LOGS, 'painel.log');
function logPainel(...a) { try { fs.mkdirSync(LOGS, { recursive: true }); fs.appendFileSync(ARQ_LOG_PAINEL, `[${new Date().toLocaleString('pt-BR')}] ${a.join(' ')}\n`); } catch {} }
process.on('uncaughtException', e => logPainel('ERRO', e && e.stack || e));

const servidor = http.createServer(async (req, res) => {
  // Protecao: so aceita pedidos deste computador e desta pagina
  const host = req.headers.host || '';
  if (host !== `127.0.0.1:${PORTA}` && host !== `localhost:${PORTA}`) return json(res, 403, { erro: 'host' });
  if (req.method === 'POST') {
    const orig = req.headers.origin || '';
    if (orig && orig !== `http://127.0.0.1:${PORTA}` && orig !== `http://localhost:${PORTA}`) return json(res, 403, { erro: 'origem' });
  }
  const url = new URL(req.url, `http://${host}`);
  const p = url.pathname;

  try {
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      let pagina; try { pagina = fs.readFileSync(path.join(AUTO, 'painel', 'index.html')); } catch { pagina = fs.readFileSync(path.join(__dirname, 'index.html')); }
      return res.end(pagina);
    }

    if (p === '/api/estado') {
      const trava = fs.existsSync(TRAVA) ? ler(TRAVA) : null;
      const f = fila();
      return json(res, 200, {
        agentes: agentes(),
        saude: saudeAgentes(),
        ativo: agenteAtivo(),
        metricas: {
          total: f.length,
          pass: f.filter(i => i.status === 'pass').length,
          bloqueados: f.filter(i => i.status === 'bloqueado' || i.status === 'falhou').length,
          pendentes: f.filter(i => !['pass', 'bloqueado', 'fechado'].includes(i.status)).length,
        },
        motor: (ler(MOTOR) || '').trim(),
        motorInfo: motorInfo(),
        trava,
        execucao: execucaoAtual(),
        proximasEtapas: proximasEtapas.map(e => ROTULO_ETAPA[e] || e),
        descartados: descartados.slice(),
        fila: f,
        agenda: await tarefasAgenda(),
        comandos: comandos.slice(-10).map(c => ({ id: c.id, agente: c.agente, texto: c.texto.slice(0, 120), inicio: c.inicio, fim: c.fim })),
        hoje: new Date().toLocaleDateString('sv-SE'),
        limites: lerCampos(),
        filaPausada: fs.existsSync(FLAG_FILA),
      });
    }

    if (p === '/api/execucoes') return json(res, 200, execucoes());
    if (p === '/api/atividade') return json(res, 200, atividade(url.searchParams.get('dias')));
    if (p === '/api/consumo') return json(res, 200, consumo(url.searchParams.get('dias')));

    if (p === '/api/qr') {
      const id = (url.searchParams.get('id') || '').replace(/[^a-z0-9-]/gi, '');
      const f = id && acharQR(id);
      if (!f) return json(res, 404, { erro: 'sem QR' });
      res.writeHead(200, { 'Content-Type': f.endsWith('.png') ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(f));
    }

    if (p === '/api/gerar-qr' && req.method === 'POST') {
      const { id } = await corpo(req);
      if (!/^\d{8}-\d{2}-[a-z0-9-]+$/.test(id || '')) return json(res, 400, { erro: 'filtro invalido' });
      const mi = motorInfo();
      if (!mi.livre && mi.travado) { fs.writeFileSync(MOTOR, 'LIVRE\r\n', 'utf8'); }
      else if (!mi.livre) return json(res, 409, { erro: `O motor do Effect House está em uso (${mi.texto}). Se nada estiver rodando, use Liberar motor no Painel.` });
      if (gerandoQR.has(id)) return json(res, 409, { erro: 'Ja estou gerando este QR.' });
      gerandoQR.add(id);
      const filho = rodar('qr', ['-Filtro', id]);
      filho.on('exit', () => gerandoQR.delete(id));
      return json(res, 200, { ok: true });
    }

    if (p === '/api/publicar' && req.method === 'POST') {
      const { id, testado } = await corpo(req);
      if (!/^\d{8}-\d{2}-[a-z0-9-]+$/.test(id || '')) return json(res, 400, { erro: 'filtro invalido' });
      if (!testado) return json(res, 400, { erro: 'Confirme que testou no Poco C75.' });
      if (statusFicha(id) !== 'pass') return json(res, 409, { erro: 'Este filtro ainda nao passou no QA.' });
      const coord = lerAgentes().filter(a => a.ativo && a.papel === 'coordenador').sort((x, y) => x.ordem - y.ordem)[0];
      if (!coord || coord.ferramenta !== 'claude') return json(res, 409, { erro: 'Para publicar, o Coordenador ativo precisa usar o Claude: só ele bloqueia as ferramentas proibidas.' });
      if (publicando.has(id)) return json(res, 409, { erro: 'Ja esta publicando.' });
      publicando.add(id);
      const filho = rodar('publicar', ['-Filtro', id]);
      filho.on('exit', () => publicando.delete(id));
      return json(res, 200, { ok: true, log: `${new Date().toLocaleDateString('sv-SE')}-publicar.log` });
    }

    if (p === '/api/agentes' && req.method === 'GET') return json(res, 200, agentes());
    if (p === '/api/conversa') return json(res, 200, conversa());
    if (p === '/api/arvore') return json(res, 200, arvore());
    if (p === '/api/freellm') return json(res, 200, await freeLlm());
    if (p === '/api/config-campos') {
      if (req.method === 'POST') { const { campos } = await corpo(req); const e = gravarCampos(campos); return e ? json(res, 400, { erro: e }) : json(res, 200, { ok: true }); }
      return json(res, 200, lerCampos());
    }
    if (p === '/api/abrir-pasta' && req.method === 'POST') {
      const { qual } = await corpo(req);
      const dir = { backups: path.join(AUTO, 'backups'), logs: LOGS }[qual];
      if (!dir) return json(res, 400, { erro: 'pasta invalida' });
      fs.mkdirSync(dir, { recursive: true });
      spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/agentes' && req.method === 'POST') {
      const e = await corpo(req);
      const v = validarAgente(e || {}); if (v.erro) return json(res, 400, { erro: v.erro });
      const lista = lerAgentes();
      let alvo = null;
      if (e.id) { alvo = lista.find(a => a.id === e.id); if (!alvo) return json(res, 404, { erro: 'Agente não encontrado.' }); }
      if (lista.some(a => a !== alvo && a.nome.toLowerCase() === v.agente.nome.toLowerCase())) return json(res, 409, { erro: 'Já existe um agente com esse nome.' });
      if (alvo && agenteNoMotor(alvo) && (v.agente.ferramenta !== alvo.ferramenta || !v.agente.ativo || v.agente.papel !== alvo.papel || v.agente.nome !== alvo.nome))
        return json(res, 409, { erro: `${alvo.nome} está trabalhando agora. Espere terminar para mudar nome, papel, ferramenta ou desligar.` });
      let nova;
      if (alvo) { nova = lista.map(a => a === alvo ? { id: a.id, ...v.agente } : a); }
      else { if (lista.length >= 20) return json(res, 400, { erro: 'Limite de 20 agentes.' }); nova = [...lista, { id: idDoNome(v.agente.nome, lista), ...v.agente }]; }
      const prob = conferirEquipe(nova); if (prob) return json(res, 409, { erro: prob });
      salvarAgentes(nova);
      return json(res, 200, { ok: true, id: alvo ? alvo.id : nova[nova.length - 1].id });
    }

    if (p === '/api/agentes/excluir' && req.method === 'POST') {
      const { id } = await corpo(req);
      const lista = lerAgentes(); const alvo = lista.find(a => a.id === id);
      if (!alvo) return json(res, 404, { erro: 'Agente não encontrado.' });
      if (agenteNoMotor(alvo)) return json(res, 409, { erro: `${alvo.nome} está trabalhando agora. Espere terminar ou clique em Parar.` });
      const nova = lista.filter(a => a !== alvo);
      const prob = conferirEquipe(nova); if (prob) return json(res, 409, { erro: prob });
      salvarAgentes(nova);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/agentes/ordem' && req.method === 'POST') {
      const { id, direcao } = await corpo(req);
      const lista = lerAgentes(); const alvo = lista.find(a => a.id === id);
      if (!alvo || !['subir', 'descer'].includes(direcao)) return json(res, 400, { erro: 'invalido' });
      const grupo = lista.filter(a => a.papel === alvo.papel).sort((x, y) => x.ordem - y.ordem);
      const i = grupo.indexOf(alvo), j = direcao === 'subir' ? i - 1 : i + 1;
      if (j < 0 || j >= grupo.length) return json(res, 200, { ok: true });
      [grupo[i], grupo[j]] = [grupo[j], grupo[i]];
      grupo.forEach((a, k) => { a.ordem = k + 1; });
      salvarAgentes(lista);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/logs') {
      let arqs = []; try { arqs = fs.readdirSync(LOGS).filter(f => f.endsWith('.log')).sort((a, b) => (/^\d/.test(b) - /^\d/.test(a)) || b.localeCompare(a)); } catch {}
      return json(res, 200, arqs.slice(0, 40));
    }

    if (p === '/api/log') {
      const nome = path.basename(url.searchParams.get('nome') || '');
      const desde = parseInt(url.searchParams.get('desde') || '0', 10) || 0;
      const f = path.join(LOGS, nome);
      if (!nome.endsWith('.log') || !fs.existsSync(f)) return json(res, 200, { texto: '', tamanho: 0 });
      const buf = fs.readFileSync(f);
      const ini = desde > buf.length ? 0 : desde;
      return json(res, 200, { texto: buf.slice(ini).toString('utf8').replace(/\uFEFF/g, ''), tamanho: buf.length, reiniciou: desde > buf.length });
    }

    if (p === '/api/rodar' && req.method === 'POST') {
      const b = await corpo(req);
      const etapas = Array.isArray(b.etapas) ? b.etapas : [b.etapa];
      if (!etapas.length || etapas.length > 4 || !etapas.every(e => ['teste', 'manha', 'construcao', 'semanal'].includes(e))) return json(res, 400, { erro: 'etapa invalida' });
      if (execucaoAtual()) return json(res, 409, { erro: `Já está rodando: ${ROTULO_ETAPA[execucaoAtual().etapa] || execucaoAtual().etapa}. Espere terminar ou clique em Parar.` });
      if (etapas[0] !== 'teste' && fs.existsSync(TRAVA) && !execucaoAtual()) { try { fs.unlinkSync(TRAVA); } catch {} }
      if (etapas[0] !== 'teste' && fs.existsSync(TRAVA)) return json(res, 409, { erro: 'Existe outra execucao (fabrica.lock). Use Parar se ela travou.' });
      if (etapas.includes('construcao') && fs.existsSync(FLAG_FILA)) return json(res, 409, { erro: 'A fila está pausada. Clique em Retomar fila para construir.' });
      proximasEtapas = etapas.slice(1);
      iniciarEtapa(etapas[0]);
      return json(res, 200, { ok: true, log: `${new Date().toLocaleDateString('sv-SE')}-${etapas[0]}.log` });
    }

    if (p === '/api/abrir-projeto' && req.method === 'POST') {
      const { id } = await corpo(req);
      if (!/^\d{8}-\d{2}-[a-z0-9-]+$/.test(id || '')) return json(res, 400, { erro: 'filtro invalido' });
      const f = acharProjeto(id);
      if (!f) return json(res, 404, { erro: 'Não achei o projeto (.ehproj) deste filtro na pasta filtros.' });
      spawn('explorer.exe', [f], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
      return json(res, 200, { ok: true });
    }

    if (p === '/api/cancelar-qr' && req.method === 'POST') {
      const { id } = await corpo(req);
      if (!/^\d{8}-\d{2}-[a-z0-9-]+$/.test(id || '')) return json(res, 400, { erro: 'filtro invalido' });
      // acha o PowerShell da etapa qr deste filtro (mesmo se foi iniciado antes de reabrir o painel) e encerra a arvore
      const cmd = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*fabrica.ps1*-Etapa qr*-Filtro ${id}*' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }`;
      execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true }, () => {
        gerandoQR.delete(id);
        const m = (ler(MOTOR) || '').trim();
        if (m.includes(id) && /\bQR\b/.test(m)) { try { fs.writeFileSync(MOTOR, 'LIVRE\r\n', 'utf8'); } catch {} }
        json(res, 200, { ok: true });
      });
      return;
    }

    if (p === '/api/descartar' && req.method === 'POST') {
      const { ids, motivo, desfazer } = await corpo(req);
      if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every(i => /^\d{8}-\d{2}-[a-z0-9-]+$/.test(i))) return json(res, 400, { erro: 'filtros invalidos' });
      const motor = (ler(MOTOR) || '').trim(); const feitos = []; const pulados = [];
      const quando = new Date().toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
      for (const id of ids) {
        const st = statusFicha(id);
        if (desfazer) {
          const f = path.join(REPO, 'filtros', id, 'ficha.md'); const t = ler(f);
          if (t && /DESCARTADO/.test(t)) { escreverAtomico(f, t.replace(/\r?\n- DESCARTADO pelo usuario[^\r\n]*/g, '')); feitos.push(id); } else pulados.push(id);
          continue;
        }
        if (st === 'fechado' || st === 'descartado' || (!/^LIVRE/i.test(motor) && motor.includes(id))) { pulados.push(id); continue; }
        anotarFicha(id, `- DESCARTADO pelo usuario em ${quando} (botao Descartar do painel)${motivo ? ': ' + String(motivo).replace(/[\r\n]+/g, ' ').slice(0, 200) : ''}. Nao construir, nao publicar. Arquivos mantidos.`);
        feitos.push(id);
      }
      return json(res, 200, { ok: true, feitos, pulados });
    }

    if (p === '/api/liberar-motor' && req.method === 'POST') {
      const mi = motorInfo();
      if (mi.livre) return json(res, 200, { ok: true });
      if (mi.painelOcupado) return json(res, 409, { erro: 'Há uma execução rodando pelo painel. Use Parar.' });
      fs.writeFileSync(MOTOR, 'LIVRE\r\n', 'utf8');
      return json(res, 200, { ok: true });
    }

    if (p === '/api/parar' && req.method === 'POST') {
      const ex = execucaoAtual();
      if (execucao && execucao.filho.pid) execFile('taskkill', ['/PID', String(execucao.filho.pid), '/T', '/F'], { windowsHide: true }, () => {});
      {
        // encerra todo PowerShell da fabrica (do painel ou da Agenda) e tudo que ele abriu
        const cmd = `Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*fabrica.ps1*-Etapa*' -and $_.CommandLine -notlike '*-Etapa comando*' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }`;
        await new Promise(ok => execFile('powershell.exe', ['-NoProfile', '-Command', cmd], { windowsHide: true }, () => ok()));
      }
      try { fs.unlinkSync(TRAVA); } catch {}
      try { fs.writeFileSync(MOTOR, 'LIVRE\r\n', 'utf8'); } catch {}
      execucao = null; proximasEtapas = [];
      return json(res, 200, { ok: true });
    }

    if (p === '/api/comando' && req.method === 'POST') {
      const { agente, texto } = await corpo(req);
      const ag = lerAgentes().find(a => a.id === agente);
      if (!ag || !texto || !texto.trim()) return json(res, 400, { erro: 'Escolha um agente e escreva o comando.' });
      if (!ag.ativo) return json(res, 400, { erro: `${ag.nome} está desligado. Ligue-o em Agentes.` });
      if (ag.papel === 'construtor') return json(res, 400, { erro: 'Construtores só trabalham pela fila, um de cada vez no Effect House.' });
      fs.mkdirSync(TMP, { recursive: true });
      const id = Date.now().toString(36);
      const arq = path.join(TMP, `comando-${id}.txt`);
      fs.writeFileSync(arq, texto, 'utf8');
      const filho = rodar('comando', ['-Agente', agente, '-TextoArquivo', arq]);
      const c = { id, agente, texto, inicio: new Date().toISOString(), fim: null };
      comandos.push(c); if (comandos.length > 50) comandos.shift();
      filho.on('exit', () => { c.fim = new Date().toISOString(); });
      return json(res, 200, { ok: true, log: `${new Date().toLocaleDateString('sv-SE')}-comando.log` });
    }

    if (p === '/api/agenda' && req.method === 'POST') {
      const { tarefa, acao } = await corpo(req);
      const nome = TAREFAS[tarefa];
      if (!nome || !['ativar', 'desativar'].includes(acao)) return json(res, 400, { erro: 'invalido' });
      return execFile('schtasks', ['/change', '/tn', nome, acao === 'ativar' ? '/enable' : '/disable'], { windowsHide: true, encoding: 'latin1' },
        (err, out, errOut) => json(res, err ? 500 : 200, { ok: !err, saida: (out || '') + (errOut || '') }));
    }

    if (p === '/api/config') {
      const f = path.join(AUTO, 'config.ps1');
      if (req.method === 'POST') {
        const { texto } = await corpo(req);
        if (typeof texto !== 'string' || !texto.includes('$Repo')) return json(res, 400, { erro: 'config invalido' });
        escreverAtomico(f, texto);
        return json(res, 200, { ok: true });
      }
      return json(res, 200, { texto: lerConfig().texto });
    }

    if (p === '/api/arquivo') {
      const rel = url.searchParams.get('caminho');
      const abs = caminhoSeguro(rel);
      if (!abs) return json(res, 400, { erro: 'Caminho nao permitido (so .md em ' + EDITAVEIS.join(', ') + ')' });
      if (req.method === 'POST') {
        const { texto } = await corpo(req);
        if (typeof texto !== 'string') return json(res, 400, { erro: 'texto invalido' });
        escreverAtomico(abs, texto);
        return json(res, 200, { ok: true });
      }
      const t = ler(abs);
      return json(res, 200, { existe: t !== null, texto: t || '' });
    }

    if (p === '/api/modelos') { const f = url.searchParams.get('ferramenta') || ''; return json(res, 200, { modelos: modelosDaCli(f) }); }
    if (p === '/api/modelo/testar' && req.method === 'POST') { const { ferramenta, modelo } = await corpo(req); return json(res, 200, await testarModeloCli(String(ferramenta || ''), String(modelo || '').trim())); }
    if (p === '/api/freellm/modelos') return json(res, 200, await listarModelosFreeLlm());
    if (p === '/api/freellm/testar' && req.method === 'POST') {
      const { modelos } = await corpo(req);
      const lista = (Array.isArray(modelos) ? modelos : []).filter(m => typeof m === 'string' && /^[\w.\/:\-]{1,120}$/.test(m)).slice(0, 12);
      const out = []; for (const m of lista) out.push(await testarModeloFreeLlm(m.replace(/^freellmapi\//, '')));
      return json(res, 200, { resultados: out });
    }
    if (p === '/api/diag') {
      const rodaPipe = (args, ms) => new Promise(ok => { const t0 = Date.now(); execFile('powershell.exe', args, { cwd: REPO, windowsHide: true, timeout: ms, maxBuffer: 4e6 }, (err, out, e2) => ok({ ms: Date.now() - t0, codigo: err ? (err.code ?? String(err.signal || err.message)) : 0, saida: String(out || '').slice(-4000), erro: String(e2 || '').slice(-4000) })); });
      const r = { node: process.version, exe: process.execPath, pkg: !!process.pkg, plataforma: process.platform, path: (process.env.PATH || '').split(';').filter(x => /powershell|system32/i.test(x)) };
      r.versao = await rodaPipe(['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString(); (Get-Command powershell).Source'], 30000);
      if (url.searchParams.get('etapa') === 'teste') r.teste = await rodaPipe(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', FABRICA, '-Etapa', 'teste'], 170000);
      const f = path.join(TMP, 'diag-destacado.txt'); try { fs.unlinkSync(f); } catch {}
      fs.mkdirSync(TMP, { recursive: true }); const fd = fs.openSync(f, 'w');
      const c = spawn('powershell.exe', ['-NoProfile', '-Command', "'destacado ok'; $PSVersionTable.PSVersion.ToString()"], { cwd: REPO, windowsHide: true, detached: true, stdio: ['ignore', fd, fd] });
      r.destacado = await new Promise(ok => { let fim = null; c.on('exit', (code) => { fim = code; }); c.on('error', e => { fim = 'erro ' + e.message; }); setTimeout(() => ok({ codigo: fim, saida: ler(f) }), 6000); });
      try { fs.closeSync(fd); } catch {}
      return json(res, 200, r);
    }
    if (p === '/api/reiniciar' && req.method === 'POST') {
      if (!process.pkg) return json(res, 400, { erro: 'so no exe' });
      const espera = Math.min(120, Math.max(2, parseInt(url.searchParams.get('espera') || '3', 10) || 3));
      const linha = `cmd.exe /d /c timeout /t ${espera} /nobreak >nul & start "" "${process.execPath}"`;
      const lancador = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${aspas(linha)}; CurrentDirectory = ${aspas(AUTO)}; ProcessStartupInformation = $si }
"$($r.ReturnValue)"`;
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(lancador, 'utf16le').toString('base64')], { windowsHide: true, timeout: 60000 },
        (err, out) => { json(res, 200, { ok: !err && /^0/.test(String(out).trim()), espera }); if (!err) setTimeout(desligar, 300); });
      return;
    }
    if (p === '/api/desligar' && req.method === 'POST') { json(res, 200, { ok: true }); setTimeout(desligar, 300); return; }
    // ---------- tempo real ----------
    if (p === '/api/eventos') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 2000\n\n'); clientesSSE.add(res);
      req.on('close', () => clientesSSE.delete(res));
      return;
    }
    // ---------- filtros ----------
    if (p === '/api/filtros' && req.method === 'POST') {
      const r = criarFiltro(await corpo(req));
      if (r.erro) return json(res, 400, r);
      avisarMudanca('pipeline'); return json(res, 200, { ok: true, id: r.id });
    }
    if (p === '/api/filtros/novo-id') return json(res, 200, { id: proximoId(url.searchParams.get('nome') || 'filtro') });
    if (p === '/api/filtro') {
      const id = url.searchParams.get('id') || '';
      if (!RE_ID.test(id)) return json(res, 400, { erro: 'filtro invalido' });
      const d = detalheFiltro(id); return d ? json(res, 200, d) : json(res, 404, { erro: 'Filtro fora da fila.' });
    }
    if (p === '/api/filtros/ordem' && req.method === 'POST') {
      const { ids } = await corpo(req);
      if (!Array.isArray(ids) || ids.length > 200 || !ids.every(i => RE_ID.test(i))) return json(res, 400, { erro: 'ordem invalida' });
      gravarJson(ARQ_PRIO, [...new Set(ids)]); avisarMudanca('estado'); return json(res, 200, { ok: true });
    }
    if (p === '/api/filtros/pausar' && req.method === 'POST') {
      const { id, pausado } = await corpo(req);
      if (!RE_ID.test(id || '')) return json(res, 400, { erro: 'filtro invalido' });
      const l = lerLista(ARQ_PAUSA).filter(x => x !== id); if (pausado) l.push(id);
      gravarJson(ARQ_PAUSA, l); avisarMudanca('estado'); return json(res, 200, { ok: true });
    }
    if (p === '/api/fila/pausar' && req.method === 'POST') {
      const { pausada } = await corpo(req);
      fs.mkdirSync(ESTADO, { recursive: true });
      if (pausada) fs.writeFileSync(FLAG_FILA, new Date().toISOString()); else { try { fs.unlinkSync(FLAG_FILA); } catch {} }
      avisarMudanca('estado'); return json(res, 200, { ok: true });
    }
    if (p === '/api/filtros/acao' && req.method === 'POST') {
      const { id, acao, agente } = await corpo(req);
      if (!RE_ID.test(id || '') || !['qa', 'reconstruir'].includes(acao)) return json(res, 400, { erro: 'pedido invalido' });
      if (execucaoAtual()) return json(res, 409, { erro: 'Já existe uma execução rodando. Espere terminar ou clique em Parar.' });
      const st = statusFicha(id);
      if (acao === 'qa') {
        if (!['em_andamento', 'pass', 'falhou'].includes(st)) return json(res, 409, { erro: 'Só dá para refazer o QA de um filtro já construído.' });
        iniciarEtapa('qa', ['-Filtro', id]); return json(res, 200, { ok: true, log: `${new Date().toLocaleDateString('sv-SE')}-qa.log` });
      }
      if (['pass', 'fechado', 'bloqueado', 'descartado'].includes(st)) return json(res, 409, { erro: { pass: 'Este filtro já passou no QA.', fechado: 'Filtro publicado: a fábrica não mexe mais nele.', bloqueado: 'Filtro bloqueado. Veja o motivo na ficha antes de reconstruir.', descartado: 'Filtro descartado.' }[st] });
      const ag = lerAgentes().find(a => a.id === agente);
      if (!ag || ag.papel !== 'construtor') return json(res, 400, { erro: 'Escolha um construtor.' });
      if (!ag.ativo) return json(res, 400, { erro: `${ag.nome} está desligado. Ligue-o em Agentes.` });
      if (!motorInfo().livre) return json(res, 409, { erro: 'O motor do Effect House está em uso.' });
      fs.mkdirSync(ESTADO, { recursive: true });
      escreverAtomico(path.join(ESTADO, id + '.txt'), '0', { backup: true });
      iniciarEtapa('construcao', ['-Filtro', id, '-Agente', ag.id]);
      return json(res, 200, { ok: true, log: `${new Date().toLocaleDateString('sv-SE')}-construcao.log` });
    }
    if (p === '/api/abrir' && req.method === 'POST') {
      const { id, onde } = await corpo(req);
      if (!RE_ID.test(id || '') || !['pasta', 'vscode'].includes(onde)) return json(res, 400, { erro: 'pedido invalido' });
      const dir = path.join(REPO, 'filtros', id);
      if (!fs.existsSync(dir)) return json(res, 404, { erro: 'A pasta deste filtro ainda não existe (ele não foi construído).' });
      abrirNoWindows(onde, dir); return json(res, 200, { ok: true });
    }
    // ---------- agentes ----------
    if (p === '/api/agente/vivo') {
      const id = String(url.searchParams.get('id') || '').replace(/[^A-Za-z0-9]/g, ''); const f = path.join(TMP, id + '-vivo.txt');
      let st = null; try { st = fs.statSync(f); } catch {}
      if (!id || !st) return json(res, 200, { linhas: [], em: null });
      const t = (ler(f) || '').split(/\r?\n/).filter(Boolean);
      return json(res, 200, { linhas: t.slice(-40), total: t.length, em: new Date(st.mtimeMs).toISOString() });
    }
    if (p === '/api/agente/ultima') return json(res, 200, ultimaDoAgente(url.searchParams.get('id') || ''));
    if (p === '/api/agente/versoes') return json(res, 200, versoesAgente(url.searchParams.get('id') || ''));
    if (p === '/api/agente/restaurar' && req.method === 'POST') {
      const { id, arquivo } = await corpo(req);
      const v = versoesAgente(id).find(x => x.arquivo === arquivo);
      if (!v) return json(res, 404, { erro: 'Versão não encontrada.' });
      const lista = lerAgentes(); const alvo = lista.find(a => a.id === id);
      if (alvo && agenteNoMotor(alvo)) return json(res, 409, { erro: `${alvo.nome} está trabalhando agora.` });
      const nova = alvo ? lista.map(a => a.id === id ? v.agente : a) : [...lista, v.agente];
      const prob = conferirEquipe(nova); if (prob) return json(res, 409, { erro: prob });
      salvarAgentes(nova); avisarMudanca('automacao'); return json(res, 200, { ok: true });
    }
    // ---------- backups ----------
    if (p === '/api/backups') return json(res, 200, backups());
    if (p === '/api/backup') {
      const b = backups().find(x => x.arquivo === url.searchParams.get('arquivo'));
      if (!b) return json(res, 404, { erro: 'Backup não encontrado.' });
      const abs = caminhoOriginal(b.original);
      return json(res, 200, { ...b, texto: ler(path.join(BACKUPS, b.arquivo)) || '', atual: abs ? ler(abs) : null, restauravel: !!abs });
    }
    if (p === '/api/backup/restaurar' && req.method === 'POST') {
      const { arquivo } = await corpo(req);
      const b = backups().find(x => x.arquivo === arquivo);
      if (!b) return json(res, 404, { erro: 'Backup não encontrado.' });
      const abs = caminhoOriginal(b.original); if (!abs) return json(res, 400, { erro: 'Este arquivo não pode ser restaurado pelo painel.' });
      if (execucaoAtual() && /agentes\.json|config\.ps1/.test(b.original)) return json(res, 409, { erro: 'Espere a execução atual terminar para restaurar agentes ou configuração.' });
      const texto = ler(path.join(BACKUPS, b.arquivo));
      if (abs === ARQ_AGENTES) { const j = lerJson(path.join(BACKUPS, b.arquivo), null); if (!j || !Array.isArray(j.agentes)) return json(res, 400, { erro: 'Backup de agentes inválido.' }); const prob = conferirEquipe(j.agentes); if (prob) return json(res, 409, { erro: prob }); }
      escreverAtomico(abs, texto); avisarMudanca('automacao');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/abrir-pasta-backups' && req.method === 'POST') { fs.mkdirSync(BACKUPS, { recursive: true }); abrirNoWindows('pasta', BACKUPS); return json(res, 200, { ok: true }); }
    // ---------- logs ----------
    if (p === '/api/logs/arquivar' && req.method === 'POST') {
      const { dias } = await corpo(req); const n = Math.min(90, Math.max(1, parseInt(dias, 10) || 7));
      const limite = new Date(Date.now() - n * 864e5).toLocaleDateString('sv-SE');
      const dest = path.join(LOGS, 'arquivo'); fs.mkdirSync(dest, { recursive: true });
      let movidos = 0;
      for (const f of fs.readdirSync(LOGS)) { const m = f.match(/^(\d{4}-\d{2}-\d{2})-.*\.log$/); if (m && m[1] < limite) { try { fs.renameSync(path.join(LOGS, f), path.join(dest, f)); movidos++; } catch {} } }
      return json(res, 200, { ok: true, movidos });
    }
    // ---------- agenda ----------
    if (p === '/api/agenda-detalhe') return json(res, 200, await agendaDetalhe(url.searchParams.has('forcar')));
    if (p === '/api/agenda/horario' && req.method === 'POST') {
      const { tarefa, hora } = await corpo(req);
      if (!TAREFAS[tarefa] || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hora || '')) return json(res, 400, { erro: 'Horário inválido.' });
      const e = await mudarHorario(tarefa, hora);
      agendaCache.t = 0;
      return e ? json(res, 500, { erro: 'O Windows recusou a mudança: ' + e }) : json(res, 200, { ok: true });
    }

    json(res, 404, { erro: 'nao encontrado' });
  } catch (e) { json(res, 500, { erro: String(e && e.message || e) }); }
});

function abrirJanela(alvo = '') {
  const url = `http://127.0.0.1:${PORTA}/${alvo ? '#' + encodeURIComponent(alvo) : ''}`;
  // Janela de app (sem barra do navegador) pelo Edge; se falhar, navegador padrao
  const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(f => fs.existsSync(f));
  if (edge) spawn(edge, [`--app=${url}`, '--window-size=1440,900'], { detached: true, stdio: 'ignore' }).unref();
  else spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

servidor.on('error', (e) => {
  if (e.code === 'EADDRINUSE') { logPainel('Painel ja estava aberto. Abrindo a janela.'); abrirJanela(); setTimeout(() => process.exit(0), 1500); }
  else { logPainel('ERRO servidor', e && e.stack || e); }
});
servidor.listen(PORTA, '127.0.0.1', () => {
  logPainel(`Painel no ar em http://127.0.0.1:${PORTA} (pasta ${AUTO})`);
  esconderConsole(); iniciarVigias(); iniciarBandeja();
  if (!process.argv.includes('--sem-janela')) abrirJanela();
});
process.on('SIGINT', desligar); process.on('SIGTERM', desligar);
