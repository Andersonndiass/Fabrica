# ==========================================================
# Configuracao da Fabrica (orquestrador sem OpenBot)
# ASCII de proposito (PowerShell 5.1).
# AGENTES (nome, papel, ferramenta, modelo, ordem, ativo) ficam em agentes.json
# e sao editados na tela Agentes do painel. Os modelos abaixo so valem se agentes.json sumir.
# ==========================================================

$Repo            = 'D:\filtro_ttk'
$InicioAutomacao = '2026-11-23'   # so retoma lotes a partir desta data (nunca mexe em lotes antigos/publicados)

# --- Limites (freios do fluxo-automatico.md) ---
$MaxFiltrosPorLote    = 5
$MaxPendentesParaNovoLote = 5     # se ja houver 5+ filtros sem PASS/BLOQUEADO, nao cria lote novo
$TimeoutConstrucaoMin = 30        # construtor travado -> BLOQUEADO
$TimeoutCoordenadorMin = 40
$TimeoutAuxiliarMin   = 15

# --- Coordenador: Claude Code ---
$ClaudeModelo   = 'sonnet'
# Servidores do plugin ehai no Claude Code (claude mcp list mostra plugin:ehai:ehai e plugin:ehai:eh)
$EhaiServidores = @('plugin_ehai_ehai','plugin_ehai_eh')
$EhaiServidor   = 'ehai'          # so para o teste (procura este texto no claude mcp list)
# Ferramentas que NUNCA podem rodar (bloqueio real no Claude Code):
$FerramentasProibidas = @('effect_publish','auth_logout','effect_delete','effect_submit')

# --- Usar o FreeLLMAPI (gratis) tambem no Coordenador e no Construtor A? ---
# $false = forca o plano proprio (Claude / OpenAI). Recomendado: modelo gratuito erra o ehai e faz QA fraco.
$ClaudeViaFreeLLM = $false
$CodexViaFreeLLM  = $false

# --- Construtor A: Codex CLI ---
$CodexModelo    = 'gpt-6.2-sol'
# --- Construtor B: Gemini CLI ---
$GeminiModelo   = ''              # vazio = padrao do gemini
# --- Auxiliar: OpenCode via FreeLLMAPI (gratis) ---
$FreeLlmUrl     = 'http://127.0.0.1:31415'   # porta do app desktop
# --- Quanto do trabalho vai para os modelos gratuitos ---
# $true = o Auxiliar (gratis) faz radar, rascunho dos briefings, fechamento e semanal; o Claude so revisa.
$GratisPrimeiro      = $true
# Modelo gratuito "forte" para radar, briefings e Construtor C. Vazio = padrao do OpenCode.
# Rode a etapa Testar: o log lista os modelos do FreeLLMAPI (ex.: freellmapi/auto:smart).
$OpenCodeModeloForte = ''
# Construtor C: OpenCode + FreeLLMAPI + ehai. Ultima opcao antes de parar a fila por falta de tokens.
$ConstrutorCAtivo    = $false
$EhaiComando         = "$env:USERPROFILE\.ehai\runtime\current\bin\ehai.cmd"

$OpenCodeModelo = ''              # vazio = modelo padrao que o app FreeLLMAPI configurou no OpenCode

# Textos que indicam "sem tokens / cota" na saida dos CLIs
$PadraoSemTokens = 'quota|rate.?limit|usage limit|limite de uso|insufficient|exceeded|429|resource_exhausted|out of credits|out of usage|usage credits|hit your .{0,20}limit|billing'
