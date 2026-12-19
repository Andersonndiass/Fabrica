<#
  Fabrica de filtros - orquestrador sem OpenBot.
  Segue pipeline\fluxo-automatico.md.

  Uso:
    powershell -ExecutionPolicy Bypass -File D:\filtro_ttk\automacao\fabrica.ps1 -Etapa teste
    ... -Etapa manha       (08:00: radar + lote de 5)
    ... -Etapa construcao  (09:00: construcao em fila + QA + fechamento)
    ... -Etapa semanal     (segunda: desempenho)

  Nunca publica, submete ou desloga. Publicar e sempre manual.
#>
param(
  [Parameter(Mandatory=$true)]
  [ValidateSet('teste','manha','construcao','semanal','comando','publicar','qr','qa')]
  [string]$Etapa,
  [string]$Filtro = '',
  [string]$Agente = 'coordenador',
  [string]$TextoArquivo = ''
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'config.ps1')

$Hoje     = Get-Date -Format 'yyyy-MM-dd'
$HojeId   = Get-Date -Format 'yyyyMMdd'
$DirLogs  = Join-Path $PSScriptRoot 'logs'
$DirEst   = Join-Path $PSScriptRoot 'estado'
$DirTmp   = Join-Path $PSScriptRoot 'tmp'
foreach ($d in @($DirLogs,$DirEst,$DirTmp)) { if (-not (Test-Path $d)) { New-Item -ItemType Directory $d | Out-Null } }
$Log      = Join-Path $DirLogs "$Hoje-$Etapa.log"
$Trava    = Join-Path $PSScriptRoot 'fabrica.lock'
$Motor    = Join-Path $Repo 'pipeline\motor.md'
$Ponto    = [string][char]0x00B7

function Log([string]$m) {
  $l = "[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $m
  Write-Host $l
  for ($k = 0; $k -lt 10; $k++) { try { Add-Content -Path $Log -Value $l -Encoding UTF8 -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 200 } }
}

function Avisar([string]$titulo, [string]$texto) {
  Log "AVISO: $titulo - $texto"
  try {
    Add-Type -AssemblyName System.Windows.Forms
    $n = New-Object System.Windows.Forms.NotifyIcon
    $n.Icon = [System.Drawing.SystemIcons]::Information
    $n.Visible = $true
    $n.ShowBalloonTip(15000, "Fabrica: $titulo", $texto, 'Info')
    Start-Sleep -Seconds 5
    $n.Dispose()
  } catch {}
}

# ---------- trava: nunca duas execucoes ao mesmo tempo ----------
if ($Etapa -notin @('teste','comando','publicar','qr','qa')) {
  if (Test-Path $Trava) {
    $idade = (Get-Date) - (Get-Item $Trava).LastWriteTime
    if ($idade.TotalHours -lt 8) { Log "Outra execucao em andamento ($(Get-Content $Trava)). Saindo."; exit 0 }
    Log "Trava antiga (>8h) ignorada."
  }
  Set-Content $Trava "$Etapa $(Get-Date -Format s)"
}

# ---------- executor generico com timeout ----------
function Rodar([string]$nome, [string]$exe, [string[]]$argumentos, [string]$prompt, [int]$timeoutMin) {
  $tag = [guid]::NewGuid().ToString('N').Substring(0,6)
  $pf  = Join-Path $DirTmp ("$nome-$tag-prompt.txt")
  $out = Join-Path $DirTmp ("$nome-saida.txt")
  Set-Content -Path $pf -Value $prompt -Encoding UTF8
  Log ">> $nome : $exe $($argumentos -join ' ')"
  $vivo = Join-Path $DirTmp ("$nome-vivo.txt")
  $job = Start-Job -ScriptBlock {
    param($repo,$exe,$args2,$pf,$vivo)
    Set-Location $repo
    # O agente roda num console proprio e escondido: assim o Ctrl+C que alguns CLIs (OpenCode)
    # mandam ao console quando terminam nao derruba a fabrica junto.
    function Q([string]$a) { if ($a -eq '') { return '""' }; if ($a -notmatch '[\s"]') { return $a }; return '"' + (($a -replace '(\\*)"','$1$1\"') -replace '(\\+)$','$1$1') + '"' }
    $caminho = (Get-Command $exe -ErrorAction Stop | Select-Object -First 1).Source
    $lista = (@($args2) | ForEach-Object { Q ([string]$_) }) -join ' '
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    if ($caminho -match '\.(cmd|bat)$') { $psi.FileName = $env:ComSpec; $psi.Arguments = '/d /s /c "' + (Q $caminho) + ' ' + $lista + '"' }
    else { $psi.FileName = $caminho; $psi.Arguments = $lista }
    $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true; $psi.WorkingDirectory = $repo
    $psi.RedirectStandardInput = $true; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [Text.Encoding]::UTF8; $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
    $p = [System.Diagnostics.Process]::Start($psi)
    $txt = Get-Content -Path $pf -Raw -Encoding UTF8
    if ($txt) { $b = (New-Object System.Text.UTF8Encoding $false).GetBytes($txt); $p.StandardInput.BaseStream.Write($b, 0, $b.Length); $p.StandardInput.BaseStream.Flush() }
    $p.StandardInput.Close()
    # Le a saida linha a linha e escreve um resumo ao vivo (o painel mostra o que o agente esta fazendo)
    $w = $null; try { $w = New-Object IO.StreamWriter($vivo, $false, (New-Object System.Text.UTF8Encoding $false)); $w.AutoFlush = $true } catch {}
    function Vivo([string]$l) { if ($w -and $l) { try { $w.WriteLine(((Get-Date -Format 'HH:mm:ss') + ' ' + $l)) } catch {} } }
    function Curto([string]$x, [int]$n = 140) { $x = ($x -replace '\s+', ' ').Trim(); if ($x.Length -gt $n) { $x.Substring(0, $n) + '...' } else { $x } }
    function Resumir([string]$l) {
      if ($l -notmatch '^\s*\{') { $t = ($l -replace '\x1b\[[0-9;]*m', '').Trim(); if ($t) { return (Curto $t 200) }; return '' }
      try { $j = $l | ConvertFrom-Json } catch { return '' }
      if ($j.type -eq 'assistant' -and $j.message -and $j.message.content) {
        $r = @()
        foreach ($c in $j.message.content) {
          if ($c.type -eq 'text' -and $c.text) { $r += ('Escreveu: ' + (Curto $c.text)) }
          elseif ($c.type -eq 'tool_use') {
            $i = $c.input; $n = [string]$c.name
            $alvo = ''; foreach ($k in 'file_path','path','pattern','query','command','description','url','project') { if ($i -and $i.$k) { $alvo = Curto ([string]$i.$k) 100; break } }
            $acao = switch -regex ($n) { '^Read$' {'Lendo'} '^(Write|Edit|MultiEdit)$' {'Editando'} '^(Grep|Glob)$' {'Procurando'} '^WebSearch$' {'Pesquisando na web'} '^WebFetch$' {'Abrindo pagina'} '^TodoWrite$' {'Atualizando a lista de tarefas'} '^Task$' {'Delegando para um subagente'} '^Bash$' {'Rodando comando'} 'ehai__(.+)$' {"Effect House: $($Matches[1])"} default {"Usando $n"} }
            $r += ($acao + $(if ($alvo) { ' ' + $alvo } else { '' }))
          }
        }
        return ($r -join "`n")
      }
      if ($j.type -eq 'result') { return 'Terminou.' }
      return ''
    }
    $so = $p.StandardOutput; $se = $p.StandardError
    $bo = New-Object System.Text.StringBuilder; $be = New-Object System.Text.StringBuilder
    $to = $so.ReadLineAsync(); $te = $se.ReadLineAsync()
    while ($to -or $te) {
      $mexeu = $false
      if ($to -and $to.IsCompleted) { $l = $to.Result; if ($null -eq $l) { $to = $null } else { [void]$bo.AppendLine($l); foreach ($x in ((Resumir $l) -split "`n")) { Vivo $x }; $to = $so.ReadLineAsync() }; $mexeu = $true }
      if ($te -and $te.IsCompleted) { $l = $te.Result; if ($null -eq $l) { $te = $null } else { [void]$be.AppendLine($l); Vivo (Resumir $l); $te = $se.ReadLineAsync() }; $mexeu = $true }
      if (-not $mexeu) { Start-Sleep -Milliseconds 150 }
    }
    $p.WaitForExit()
    if ($w) { try { $w.Close() } catch {} }
    $saida = $bo.ToString()
    # Claude em stream-json: devolve so o texto (respostas + resultado), sem o JSON
    if ($saida -match '(?m)^\{"type":') {
      $partes = @()
      foreach ($l in ($saida -split "`r?`n")) {
        if ($l -notmatch '^\s*\{') { if ($l.Trim()) { $partes += $l }; continue }
        try { $j = $l | ConvertFrom-Json } catch { continue }
        if ($j.type -eq 'assistant' -and $j.message.content) { foreach ($c in $j.message.content) { if ($c.type -eq 'text' -and $c.text) { $partes += $c.text } } }
        elseif ($j.type -eq 'result' -and $j.result) { $partes += [string]$j.result }
      }
      $saida = ($partes -join "`n") + "`n"
    }
    $saida + $be.ToString()
    "__EXIT__=$($p.ExitCode)"
  } -ArgumentList $Repo,$exe,$argumentos,$pf,$vivo
  $fim = Wait-Job $job -Timeout ($timeoutMin*60)
  if (-not $fim) {
    Stop-Job $job; Remove-Job $job -Force
    Log "!! $nome passou de $timeoutMin min (TRAVADO)."
    return @{ ok=$false; travado=$true; semTokens=$false; texto='' }
  }
  $texto = (Receive-Job $job | Out-String); Remove-Job $job -Force
  Set-Content -Path $out -Value $texto -Encoding UTF8
  for ($k = 0; $k -lt 10; $k++) { try { Add-Content -Path $Log -Value "----- saida $nome -----`n$texto`n-----" -Encoding UTF8 -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 200 } }
  $code = 0; if ($texto -match '__EXIT__=(\-?\d+)') { $code = [int]$Matches[1] }
  $semTok = ($texto -match $PadraoSemTokens) -and ($code -ne 0 -or $texto.Length -lt 4000)
  return @{ ok=($code -eq 0 -and -not $semTok); travado=$false; semTokens=$semTok; texto=$texto }
}

$Regras = @"
REGRAS (pipeline\fluxo-automatico.md):
- PROIBIDO: effect_publish, submeter, deletar efeito, auth_logout, apagar arquivos/projetos/assets/backups, mexer em filtro ja publicado, qualquer 3D.
- Teste no Poco C75 sempre 'pendente'. Texto publico do filtro em ingles.
- Nunca dois construtores no motor. Nao reconstruir filtro ja construido (confira a ficha).
- Trabalhe so em $Repo.
"@

# ---------- agentes (lidos de agentes.json; o painel cria, edita e exclui) ----------
$ArqAgentes = Join-Path $PSScriptRoot 'agentes.json'
function AgentesPadrao {
  return @(
    [pscustomobject]@{ id='coordenador'; nome='Coordenador'; papel='coordenador'; ferramenta='claude'; modelo=$ClaudeModelo; ativo=$true; ordem=1; timeoutMin=0 },
    [pscustomobject]@{ id='construtorA'; nome='Construtor A'; papel='construtor'; ferramenta='codex'; modelo=$CodexModelo; ativo=$true; ordem=1; timeoutMin=0 },
    [pscustomobject]@{ id='construtorB'; nome='Construtor B'; papel='construtor'; ferramenta='gemini'; modelo=$GeminiModelo; ativo=$true; ordem=2; timeoutMin=0 },
    [pscustomobject]@{ id='construtorC'; nome='Construtor C'; papel='construtor'; ferramenta='opencode'; modelo=$OpenCodeModeloForte; ativo=$ConstrutorCAtivo; ordem=3; timeoutMin=0; comEhai=$true },
    [pscustomobject]@{ id='auxiliar'; nome='Auxiliar'; papel='auxiliar'; ferramenta='opencode'; modelo=$OpenCodeModelo; ativo=$true; ordem=1; timeoutMin=0 }
  )
}
$Agentes = $null
try { if (Test-Path $ArqAgentes) { $Agentes = @((Get-Content $ArqAgentes -Raw -Encoding UTF8 | ConvertFrom-Json).agentes) } } catch { Write-Host "agentes.json invalido: $_ (usando os agentes padrao)" }
if (-not $Agentes) { $Agentes = AgentesPadrao }

function Prop($o, [string]$n, $padrao = '') {
  if ($o -and $o.PSObject.Properties[$n] -and $null -ne $o.$n -and "$($o.$n)" -ne '') { return $o.$n }
  return $padrao
}
function AgentesDoPapel([string]$papel) {
  return @($Agentes | Where-Object { (Prop $_ 'ativo' $false) -eq $true -and (Prop $_ 'papel') -eq $papel } | Sort-Object { [int](Prop $_ 'ordem' 99) })
}
function AgentePorId([string]$id) { return ($Agentes | Where-Object { $_.id -eq $id } | Select-Object -First 1) }
function SemAgente([string]$papel) { Log "Nenhum agente ativo com papel '$papel' (veja Agentes no painel)."; return @{ ok=$false; travado=$false; semTokens=$false; texto='' } }

# Separa argumentos respeitando aspas: a "b c" d -> a, b c, d
function DividirArgs([string]$s) {
  $l = @(); foreach ($m in [regex]::Matches($s, '"([^"]*)"|(\S+)')) { if ($m.Groups[1].Success) { $l += $m.Groups[1].Value } else { $l += $m.Groups[2].Value } }
  return $l
}

$script:CodexFlagsCache = @{}
function CodexFlags([string]$modelo) {
  if (-not $modelo) { $modelo = $CodexModelo }
  if ($script:CodexFlagsCache.ContainsKey($modelo)) { return $script:CodexFlagsCache[$modelo] }
  $h = (cmd /c "codex exec --help 2>&1" | Out-String)
  $f = @('exec')
  if ($h -match '--full-auto') { $f += '--full-auto' }
  elseif ($h -match '--sandbox') { $f += @('--sandbox','workspace-write') }
  if ($h -match '--skip-git-repo-check') { $f += '--skip-git-repo-check' }
  if ($h -match '--model' -and $modelo) { $f += @('-m',$modelo) }
  if ($h -match '--cd') { $f += @('-C',$Repo) }
  if (-not $CodexViaFreeLLM -and $h -match '--config') { $f += @('-c','model_provider="openai"') }
  $f += '-'
  Log "Codex: usando opcoes $($f -join ' ')"
  $script:CodexFlagsCache[$modelo] = $f
  return $f
}

function OpenCodeRodar([string]$tag, [string[]]$a, [int]$timeout, [bool]$comEhai) {
  $dados = Join-Path $PSScriptRoot 'opencode-data'
  $dst = Join-Path $dados 'opencode'
  if (-not (Test-Path $dst)) { New-Item -ItemType Directory $dst -Force | Out-Null }
  $auth = Join-Path $env:USERPROFILE '.local\share\opencode\auth.json'
  if (Test-Path $auth) { Copy-Item $auth (Join-Path $dst 'auth.json') -Force }
  $antes = @($env:XDG_DATA_HOME, $env:OPENCODE_CONFIG)
  $env:XDG_DATA_HOME = $dados
  if ($comEhai) {
    # ehai por um arquivo de configuracao proprio, com as ferramentas proibidas desligadas
    $cfg = Join-Path $PSScriptRoot "opencode-$tag.json"
    $tools = @{}; foreach ($f in $FerramentasProibidas) { $tools["ehai_$f"] = $false }
    $obj = @{ '$schema' = 'https://opencode.ai/config.json'; mcp = @{ ehai = @{ type = 'local'; enabled = $true; command = @($EhaiComando, 'mcp', '--workspace', $Repo) } }; tools = $tools }
    [IO.File]::WriteAllText($cfg, ($obj | ConvertTo-Json -Depth 6), (New-Object Text.UTF8Encoding $false))
    $env:OPENCODE_CONFIG = $cfg
  }
  try { return Rodar $tag 'opencode.cmd' $a '' $timeout }
  finally { $env:XDG_DATA_HOME = $antes[0]; $env:OPENCODE_CONFIG = $antes[1] }
}

# Roda qualquer agente conforme a ferramenta dele
function RodarAgente($ag, [string]$tarefa, [int]$timeout = 0, [string[]]$liberar = @(), [string]$modeloForcado = '') {
  $papel = [string](Prop $ag 'papel' 'apoio')
  $nome  = [string](Prop $ag 'nome' $ag.id)
  $tag   = ([string]$ag.id) -replace '[^A-Za-z0-9]',''
  $modelo = if ($modeloForcado) { $modeloForcado } else { [string](Prop $ag 'modelo' '') }
  if (-not $timeout) {
    $timeout = [int](Prop $ag 'timeoutMin' 0)
    if (-not $timeout) { $timeout = switch ($papel) { 'coordenador' { $TimeoutCoordenadorMin } 'construtor' { $TimeoutConstrucaoMin } default { $TimeoutAuxiliarMin } } }
  }
  $intro = "Voce e o agente '$nome' da Fabrica (papel: $papel)."
  # Instrucoes extras escritas no painel (com variaveis {{DATA}}, {{NOME_AGENTE}}, {{PAPEL}}, {{FILTRO}})
  $instr = [string](Prop $ag 'instrucoes' '')
  if ($instr) {
    $fid = $Filtro; if (-not $fid -and $tarefa -match '(\d{8}-\d{2}-[a-z0-9-]+)') { $fid = $Matches[1] }
    $instr = $instr.Replace('{{DATA}}', $Hoje).Replace('{{NOME_AGENTE}}', $nome).Replace('{{PAPEL}}', $papel).Replace('{{FILTRO}}', $fid)
    $intro += "`nINSTRUCOES DO USUARIO PARA ESTE AGENTE (as REGRAS abaixo continuam valendo acima delas):`n$instr"
  }
  switch ([string](Prop $ag 'ferramenta' 'claude')) {
    'claude' {
      $neg = @(); $perm = @()
      foreach ($srv in $EhaiServidores) {
        $perm += "mcp__$srv"
        foreach ($f in $FerramentasProibidas) { if ($liberar -notcontains $f) { $neg += "mcp__$($srv)__$f" } }
      }
      if (-not $ClaudeViaFreeLLM) { foreach ($v in 'ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','ANTHROPIC_MODEL') { Remove-Item "Env:$v" -ErrorAction SilentlyContinue } }
      if (-not $neg) { $neg = @('mcp__nada__nada') }
      if (-not $modelo) { $modelo = $ClaudeModelo }
      $args2 = @('-p','--output-format','stream-json','--verbose','--model',$modelo,'--permission-mode','acceptEdits',
                 '--allowedTools',("Read,Write,Edit,Glob,Grep,WebSearch,WebFetch,Task,TodoWrite," + ($perm -join ',')),
                 '--disallowedTools',($neg -join ','))
      $excecao = ''
      if ($liberar) { $excecao = "`nEXCECAO DESTA TAREFA: o usuario clicou em 'Aprovar e publicar' no painel. Voce pode usar $($liberar -join ', ') SOMENTE para o filtro citado na tarefa. Todas as outras proibicoes continuam valendo." }
      return Rodar $tag 'claude' $args2 "$intro`n$Regras$excecao`n`nTAREFA:`n$tarefa" $timeout
    }
    'codex' { return Rodar $tag 'codex' (CodexFlags $modelo) "$intro`n$Regras`n`nTAREFA:`n$tarefa" $timeout }
    'gemini' {
      $a = @('--yolo'); if ($modelo) { $a += @('-m',$modelo) }
      $a += @('-p','Siga a tarefa recebida pela entrada padrao.')
      # sem isto o Gemini recusa rodar em D:\filtro_ttk ("not running in a trusted directory")
      $env:GEMINI_CLI_TRUST_WORKSPACE = 'true'
      return Rodar $tag 'gemini.cmd' $a "$intro`n$Regras`n`nTAREFA:`n$tarefa" $timeout
    }
    'opencode' {
      if (-not (FreeLlmNoAr)) { Log "FreeLLMAPI fora do ar: $nome pulado."; return @{ ok=$false; travado=$false; semTokens=$true; texto='' } }
      $comEhai = ($papel -eq 'construtor') -or ((Prop $ag 'comEhai' $false) -eq $true)
      $extra = if ($comEhai) { '' } else { ' So texto e arquivos .md: nunca use ehai nem o motor.' }
      $msg = ("$intro$extra $Regras TAREFA: $tarefa") -replace '[\r\n]+',' ' -replace '"',"'"
      $a = @('run'); if ($modelo) { $a += @('-m',$modelo) }; $a += $msg
      return OpenCodeRodar $tag $a $timeout $comEhai
    }
    'personalizado' {
      $exe = [string](Prop $ag 'executavel' '')
      if (-not $exe) { Log "$nome sem executavel configurado."; return @{ ok=$false; travado=$false; semTokens=$false; texto='' } }
      $a = DividirArgs (([string](Prop $ag 'argumentos' '')) -replace '\{modelo\}', $modelo)
      return Rodar $tag $exe $a "$intro`n$Regras`n`nTAREFA:`n$tarefa" $timeout
    }
    default { Log "Ferramenta desconhecida em ${nome}: $(Prop $ag 'ferramenta')"; return @{ ok=$false; travado=$false; semTokens=$false; texto='' } }
  }
}

function Coordenador([string]$tarefa, [int]$timeout = 0, [string[]]$liberar = @()) {
  $c = AgentesDoPapel 'coordenador' | Select-Object -First 1
  if (-not $c) { return SemAgente 'coordenador' }
  return RodarAgente $c $tarefa $timeout $liberar
}

function Auxiliar([string]$tarefa, [string]$modelo = '', [int]$timeout = 0) {
  $x = AgentesDoPapel 'auxiliar' | Select-Object -First 1
  if (-not $x) { Log "Nenhum Auxiliar ativo: o Coordenador assume."; return @{ ok=$false; travado=$false; semTokens=$false; texto='' } }
  $r = RodarAgente $x $tarefa $timeout @() $modelo
  if ($r.semTokens -and -not $r.texto) { $r.semTokens = $false }   # FreeLLMAPI fora do ar: so cai para o Coordenador
  return $r
}

function FreeLlmNoAr {
  # Qualquer resposta HTTP (mesmo 401 sem chave) = servidor no ar
  foreach ($u in @("$FreeLlmUrl/v1/models", "$FreeLlmUrl/")) {
    try { Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 5 | Out-Null; return $true }
    catch { if ($_.Exception.Response) { return $true } }
  }
  try { $c = New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1', ([uri]$FreeLlmUrl).Port); $c.Close(); return $true } catch { return $false }
}

# ---------- estado dos filtros ----------
function StatusFicha([string]$id) {
  $f = Join-Path $Repo "filtros\$id\ficha.md"
  if (-not (Test-Path $f)) { return 'nova' }
  $t = Get-Content $f -Raw -Encoding UTF8
  if (-not $t -or (($t -replace '(?m)^#.*$','').Trim() -eq '')) { return 'nova' }
  if ($t -cmatch 'DESCARTADO') { return 'descartado' }
  if ($t -match 'BLOQUEADO') { return 'bloqueado' }
  if ($t -match 'publicad|submetid|em revis') { return 'fechado' }
  # So a ultima linha 'QA:' decide (um 'PASS' do Test performance nao e aprovacao)
  $qa = [regex]::Matches($t, '(?m)^\W*QA\s*:[^\r\n]*')
  if ($qa.Count -gt 0) {
    $l = $qa[$qa.Count - 1].Value
    if ($l -match 'FALHOU') { return 'falhou' }
    if ($l -match '\bPASS\b') { return 'pass' }
  }
  return 'em_andamento'
}

function IdsPendentes {
  $ids = New-Object System.Collections.Generic.List[string]
  Get-ChildItem (Join-Path $Repo 'pipeline\lotes') -Filter '*.md' | Sort-Object Name | ForEach-Object {
    if ($_.BaseName.Length -lt 10 -or $_.BaseName -notmatch '^\d{4}-\d{2}-\d{2}') { return }
    if ($_.BaseName.Substring(0,10) -lt $InicioAutomacao) { return }
    foreach ($linha in (Get-Content $_.FullName -Encoding UTF8)) {
      if ($linha -match '^\s*(?:\d+\.\s+|\|\s*\d+\s*\|\s*)(\d{8}-\d{2}-[a-z0-9-]+)') {
        $id = $Matches[1]
        if (-not $ids.Contains($id) -and (StatusFicha $id) -notin @('pass','bloqueado','fechado','descartado')) { $ids.Add($id) }
      }
    }
  }
  # Pausados (painel) ficam fora; prioridades (painel) vem primeiro, na ordem escolhida
  $pausados = @(); $prio = @()
  try { $f = Join-Path $DirEst 'pausados.json'; if (Test-Path $f) { $j = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json; $pausados = @($j | ForEach-Object { [string]$_ }) } } catch {}
  try { $f = Join-Path $DirEst 'prioridades.json'; if (Test-Path $f) { $j = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json; $prio = @($j | ForEach-Object { [string]$_ }) } } catch {}
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($p in $prio) { if ($ids.Contains([string]$p) -and $pausados -notcontains $p -and -not $out.Contains([string]$p)) { $out.Add([string]$p) } }
  foreach ($i in $ids) { if ($pausados -notcontains $i -and -not $out.Contains($i)) { $out.Add($i) } }
  return ,$out
}

function Tentativas([string]$id, [int]$somar = 0) {
  $f = Join-Path $DirEst "$id.txt"
  $n = 0; if (Test-Path $f) { $n = [int](Get-Content $f) }
  if ($somar) { $n += $somar; Set-Content $f $n }
  return $n
}

function MotorSet([string]$v) { Set-Content -Path $Motor -Value $v -Encoding UTF8; Log "motor.md = $v" }

# ==========================================================
try {
switch ($Etapa) {

'teste' {
  Log "=== TESTE (nao constroi nada) ==="
  foreach ($ag in ($Agentes | Where-Object { (Prop $_ 'ativo' $false) -eq $true })) {
    $f = [string](Prop $ag 'ferramenta' 'claude')
    $c = if ($f -eq 'personalizado') { [string](Prop $ag 'executavel' '') } else { $f }
    $cmd = if ($c) { Get-Command $c -ErrorAction SilentlyContinue } else { $null }
    if ($cmd) { Log "OK  $($ag.nome) ($($ag.papel)) -> $($cmd.Source)" } else { Log "FALTA $($ag.nome): '$c' nao encontrado (instale ou ajuste o PATH)" }
  }
  if (FreeLlmNoAr) { Log "OK  FreeLLMAPI respondendo em $FreeLlmUrl" } else {
    Log "FALTA FreeLLMAPI em $FreeLlmUrl. Portas abertas pelo app:"
    try {
      $pids = (Get-Process | Where-Object { $_.ProcessName -match 'freellm' }).Id
      Get-NetTCPConnection -State Listen | Where-Object { $pids -contains $_.OwningProcess } | ForEach-Object { Log ("   {0}:{1} (pid {2})" -f $_.LocalAddress,$_.LocalPort,$_.OwningProcess) }
    } catch { Log "   nao consegui listar: $_" }
  }
  $m = (cmd /c "claude mcp list 2>&1" | Out-String)
  Log "claude mcp list:`n$m"
  if ($m -notmatch $EhaiServidor) { Log "ATENCAO: '$EhaiServidor' nao aparece. Ajuste `$EhaiServidor no config.ps1." }
  if ($env:ANTHROPIC_API_KEY) { Log "ATENCAO: ANTHROPIC_API_KEY esta definida: o Claude vai cobrar por token na API, nao no seu plano." }
  $p = IdsPendentes
  Log "Filtros pendentes na fila: $($p.Count) -> $($p -join ', ')"
  Log "motor.md: $(Get-Content $Motor -Raw -Encoding UTF8)"
  $r = Coordenador "Responda apenas: COORDENADOR OK" 5
  Log "Coordenador respondeu ok=$($r.ok)"
  if ($r.texto -match 'unrecognized_model|"model":"auto"') { Log "ATENCAO: o Claude esta respondendo pelo FreeLLMAPI (modelo auto), nao pelo seu plano. Veja ClaudeViaFreeLLM no config.ps1." }
  if (FreeLlmNoAr) {
    $r2 = Auxiliar "Responda apenas: AUXILIAR OK"; Log "Auxiliar respondeu ok=$($r2.ok)"
    $env:XDG_DATA_HOME = (Join-Path $PSScriptRoot 'opencode-data')
    $ms = (cmd /c "opencode.cmd models 2>&1" | Out-String)
    Log "Modelos do OpenCode (use um em `$OpenCodeModeloForte):`n$(($ms -split "`n" | Where-Object { $_ -match 'freellm|auto' } | Select-Object -First 25) -join "`n")"
  }
  Log "=== FIM DO TESTE. Veja este log: $Log ==="
}

'manha' {
  Log "=== MANHA ${Hoje}: radar + lote ==="
  $loteHoje = Join-Path $Repo "pipeline\lotes\$Hoje.md"
  if (Test-Path $loteHoje) { Log "Lote de hoje ja existe. Nada a fazer (1 lote por dia)."; break }
  $pend = IdsPendentes
  if ($pend.Count -ge $MaxPendentesParaNovoLote) {
    Avisar 'lote adiado' "Ja ha $($pend.Count) filtros sem construir. Nao criei lote novo para nao gastar tokens."
    break
  }
  # 1. Radar: o Auxiliar (gratis) faz tudo; o Claude so revisa
  $radar = "trends/radar-$Hoje.md"
  $ra = @{ ok = $false }
  if ($GratisPrimeiro) {
    $ra = Auxiliar ("ETAPA 1 - RADAR: leia .claude/commands/radar.md e pipeline/backlog.md. Pesquise tendencias de filtros TikTok de TOQUE (TAP) de hoje e escreva $radar com 8 a 12 ideias " +
      "(nome publico em ingles ate 25 letras, mecanica de toque, objetivo, resultado final, score de 0 a 3: 1 ponto para toque, objetivo e resultado). " +
      "Acrescente ao final de pipeline/backlog.md so as ideias com score 3 que ainda nao estao la. Nao edite outros arquivos.") $OpenCodeModeloForte 25
  }
  if ($ra.ok -and (Test-Path (Join-Path $Repo $radar))) {
    $r1 = Coordenador "REVISAO CURTA DO RADAR feito pelo Auxiliar em $radar e das linhas novas de pipeline/backlog.md: confira so score 3 (toque + objetivo + resultado), foco TAP, nada de 3D ou marca protegida, nome em ingles. Corrija ou remova o que estiver errado. Nao refaca a pesquisa." 15
  } else {
    $r1 = Coordenador "ETAPA 1 - RADAR: siga .claude/commands/radar.md. Gere $radar e atualize pipeline/backlog.md. So entra ideia com score 3 (toque + objetivo + resultado) e foco TAP."
  }
  if (-not $r1.ok -and $r1.semTokens -and $ra.ok) { Log "Coordenador sem tokens: radar do Auxiliar mantido sem revisao."; $r1 = @{ ok = $true } }
  if (-not $r1.ok) { $r1 = Coordenador "Repita a ETAPA 1 - RADAR (falhou na primeira tentativa)." }
  if (-not $r1.ok) { Avisar 'parado' 'Radar falhou duas vezes seguidas.'; break }
  # 2. Lote: o Auxiliar rascunha os briefings; o Claude escolhe/confere
  $instrLote = "escolha exatamente $MaxFiltrosPorLote ideias de score 3 do pipeline/backlog.md (nunca mais) e crie pipeline/briefings/<id>.md a partir de pipeline/_template-briefing.md (curto, texto publico em ingles) e pipeline/lotes/$Hoje.md a partir de pipeline/_template-lote.md. No lote, liste cada filtro numa linha no formato '1. <id> - <nome> - ...' com ids $HojeId-01 a $HojeId-0$MaxFiltrosPorLote."
  $rl = @{ ok = $false }
  if ($GratisPrimeiro) { $rl = Auxiliar ("ETAPA 2 - LOTE (rascunho): " + $instrLote + " Nao edite outros arquivos.") $OpenCodeModeloForte 25 }
  if ($rl.ok -and (Test-Path (Join-Path $Repo "pipeline\lotes\$Hoje.md"))) {
    $r2 = Coordenador "REVISAO CURTA DO LOTE $Hoje feito pelo Auxiliar: confira pipeline/lotes/$Hoje.md e os $MaxFiltrosPorLote briefings. Verifique: no maximo $MaxFiltrosPorLote, formato das linhas '1. <id> - <nome>', ids $HojeId-01 a $HojeId-0$MaxFiltrosPorLote, nome publico ate 25 letras e unico, texto publico em ingles, criterios de aceite claros, nada de 3D. Corrija direto nos arquivos." 15
  } else {
    $r2 = Coordenador ("ETAPA 2 - LOTE: siga .claude/commands/lote-do-dia.md, MAS " + $instrLote)
  }
  if (-not $r2.ok -and $r2.semTokens -and $rl.ok -and (Test-Path $loteHoje)) { Avisar 'lote sem revisao' 'O Coordenador ficou sem tokens. Mantive o lote do Auxiliar sem a revisao do Claude: confira os briefings no painel.'; Log "Manha concluida (lote sem revisao do Coordenador)."; break }
  if (-not $r2.ok) { $r2 = Coordenador "Repita a ETAPA 2 - LOTE (falhou na primeira tentativa)." }
  if (-not $r2.ok) { Avisar 'parado' 'Lote falhou duas vezes seguidas.'; break }
  Log "Manha concluida."
}

'construcao' {
  Log "=== CONSTRUCAO $Hoje ==="
  $unico = $Filtro -match '^\d{8}-\d{2}-[a-z0-9-]+$'
  if (-not $unico -and (Test-Path (Join-Path $DirEst 'fila-pausada'))) { Log "Fila pausada pelo painel. Nada construido (use Retomar fila)."; break }
  $fila = IdsPendentes
  if ($unico) {
    Log "Reconstrucao pedida no painel: so $Filtro."
    $fila = New-Object System.Collections.Generic.List[string]; $fila.Add($Filtro)
  }
  if ($fila.Count -eq 0) { Log "Nenhum filtro pendente."; break }
  Log "Fila: $($fila -join ', ')"
  $construtores = @(AgentesDoPapel 'construtor')
  if (-not $construtores.Count) { Avisar 'sem construtor' 'Nenhum construtor ativo. Ative ou crie um em Agentes no painel.'; break }
  if ($unico -and $Agente -ne 'coordenador') {
    $esc = $construtores | Where-Object { $_.id -eq $Agente } | Select-Object -First 1
    if ($esc) { $construtores = @($esc) + @($construtores | Where-Object { $_.id -ne $Agente }) } else { Log "Construtor '$Agente' nao esta ativo; seguindo a ordem normal." }
  }
  Log "Construtores em ordem: $(($construtores | ForEach-Object { $_.nome }) -join ' > ')"
  $feitos = 0; $falhasSeguidas = 0; $ci = 0
  for ($i = 0; $i -lt $fila.Count; $i++) {
    $id = $fila[$i]
    if ($feitos -ge $MaxFiltrosPorLote) { break }
    if ($falhasSeguidas -ge 2) { Avisar 'parado' 'Duas falhas seguidas. Fluxo interrompido.'; break }
    $st = StatusFicha $id
    if ($st -in @('pass','bloqueado','fechado','descartado')) { continue }
    $n = Tentativas $id
    if ($n -ge 2) {
      Coordenador "Marque BLOQUEADO na ficha filtros/$id/ficha.md (1 construcao + 1 correcao ja usadas) e registre o motivo em aprendizados/arquivo/." | Out-Null
      continue
    }
    $fichaTxt = ''; $fp = Join-Path $Repo "filtros\$id\ficha.md"; if (Test-Path $fp) { $fichaTxt = Get-Content $fp -Raw -Encoding UTF8 }
    $soQa = ($st -eq 'em_andamento' -and $n -ge 1 -and $fichaTxt -notmatch '(?m)^\W*QA\s*:')
    if ($soQa) { Log "$id ja foi construido; falta so o QA." }
    if (-not $soQa) {
    $tipo = if ($st -eq 'falhou') { 'CORRECAO (use o motivo FALHOU da ficha)' } else { 'CONSTRUCAO' }
    $tarefa = "MOTOR LIBERADO para $id. $tipo do filtro conforme pipeline/briefings/$id.md e pipeline/contratos-delegacao.md. Siga .claude/commands/novo-filtro.md (crie/atualize filtros/$id/ficha.md, construa via ehai, Preview, Test performance, salve o projeto). Gere a previa para TikTok e salve a imagem do QR code em filtros/$id/assets/qr_preview.png e o ID da previa na ficha (linha 'Preview TikTok: <id>'). Nao publique. Ao terminar, responda exatamente: MOTOR DEVOLVIDO: $id"

    $res = $null
    while ($ci -lt $construtores.Count) {
      $cons = $construtores[$ci]
      MotorSet "$($cons.nome) $Ponto $id $Ponto $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
      $res = RodarAgente $cons $tarefa
      if ($res.semTokens) { Log "$($cons.nome) sem tokens -> proximo construtor."; $ci++; continue }
      break
    }
    if ($ci -ge $construtores.Count) { MotorSet 'LIVRE'; Avisar 'sem tokens' "Todos os construtores sem tokens. Fila parada em $id."; break }
    MotorSet 'LIVRE'
    # So e erro de parametros se o programa saiu com erro logo no inicio (o agente pode rodar '--help' no meio do trabalho)
    $inicioTxt = if ($res.texto.Length -gt 1500) { $res.texto.Substring(0, 1500) } else { $res.texto }
    if (-not $res.ok -and $inicioTxt -match 'Usage:|unexpected argument|unrecognized|nao e reconhecido|not recognized|trusted directory|skip-trust') {
      Avisar 'erro de configuracao' "O terminal do construtor recusou os parametros. Fluxo parado sem gastar tentativa de $id. Veja o log."
      break
    }
    Tentativas $id 1 | Out-Null

    $marca = "MOTOR DEVOLVIDO:\s*$([regex]::Escape($id))"
    $vezes = ([regex]::Matches($res.texto, $marca)).Count
    if ($res.travado -or -not $res.ok -or $vezes -lt 2) {
      Log "Construtor nao devolveu $id corretamente."
      if (-not $res.travado) { Avisar 'construcao incompleta' "$($cons.nome) parou sem terminar $id (nao respondeu MOTOR DEVOLVIDO). O modelo pode ter desistido no meio: veja a saida em Agentes ou tente outro modelo." }
      $falhasSeguidas++
      if ($res.travado) { Coordenador "O construtor travou em $id (sem resposta em $TimeoutConstrucaoMin min). Marque BLOQUEADO na ficha filtros/$id/ficha.md e registre em aprendizados/arquivo/." | Out-Null; Tentativas $id 2 | Out-Null }
      continue
    }
    }

    # QA independente
    $qa = Coordenador "ETAPA 4 - REVISAO E QA de ${id}: confira diff, script e evidencias; siga .claude/commands/checar.md (agente eh-qa, knowledge/04, 05, 06). Escreva na ficha filtros/$id/ficha.md uma linha 'QA: PASS' ou 'QA: FALHOU: <motivo>'. Poco C75 fica pendente."
    if (-not $qa.ok) {
      if ($qa.semTokens) { Avisar 'QA adiado' "O Coordenador ficou sem tokens. $id ja esta construido; o QA roda na proxima Construcao (ou use Reexecutar QA no painel)."; break }
      $falhasSeguidas++; continue
    }
    $falhasSeguidas = 0
    $st2 = StatusFicha $id
    Log "QA de $id -> $st2"
    if ($st2 -eq 'pass') { $feitos++ }
    elseif ($st2 -eq 'falhou' -and (Tentativas $id) -ge 2) {
      Coordenador "QA de $id falhou de novo apos a correcao. Marque BLOQUEADO na ficha e registre em aprendizados/arquivo/. Passe ao proximo." | Out-Null
    }
    elseif ($st2 -eq 'falhou') {
      # uma correcao: recoloca no inicio da proxima volta
      Log "$id vai para 1 correcao."
      $fila.Add($id)
    }
  }

  # 5. Fechamento (nao roda na reconstrucao de um filtro so)
  if ($unico) { Log "Reconstrucao de $Filtro concluida: $(StatusFicha $Filtro)."; break }
  $instrFech = "ETAPA 5 - FECHAMENTO: siga .claude/commands/fechamento.md."
  $f = @{ ok = $false }
  if ($GratisPrimeiro) { $f = Auxiliar ($instrFech + " Atualize os lotes desde $InicioAutomacao e catalogo/registro-filtros.md copiando o que esta nas fichas (status, QA, Preview). Escreva pipeline/lotes/$Hoje-resumo.md com UMA tabela: ID | nome | construido | QA | Preview (id) | performance (predicao) | pendencias | Poco C75 (pendente). Nao invente dados: o que nao estiver na ficha fica 'sem dado'. Sem link de publicacao.") $OpenCodeModeloForte 20 }
  if (-not $f.ok -or -not (Test-Path (Join-Path $Repo "pipeline\lotes\$Hoje-resumo.md"))) { $f = Coordenador "ETAPA 5 - FECHAMENTO: siga .claude/commands/fechamento.md. Atualize os lotes desde $InicioAutomacao e catalogo/registro-filtros.md. Escreva pipeline/lotes/$Hoje-resumo.md com UMA tabela: ID | nome | construido | QA | Preview (id) | performance (predicao) | pendencias | Poco C75 (pendente). Sem link de publicacao e sem pedir autorizacao em nome do usuario." }
  Avisar 'fechamento' "Construidos com PASS hoje: $feitos. Resumo em pipeline\lotes\$Hoje-resumo.md"
}

'comando' {
  if (-not $TextoArquivo -or -not (Test-Path $TextoArquivo)) { Log "Sem texto de comando."; break }
  $txt = Get-Content $TextoArquivo -Raw -Encoding UTF8
  Log "=== COMANDO para $Agente ==="
  $pd = ($txt -replace '\s+',' ').Trim(); if ($pd.Length -gt 600) { $pd = $pd.Substring(0,600) + '...' }
  Log "PEDIDO: $pd"
  $ag = AgentePorId $Agente
  if (-not $ag) { $ag = AgentesDoPapel $Agente | Select-Object -First 1 }
  if (-not $ag) { Log "Agente '$Agente' nao existe."; break }
  if ((Prop $ag 'papel') -eq 'construtor') { Log "Construtores so trabalham pela fila (motor do Effect House)."; break }
  $r = RodarAgente $ag $txt
  Log "=== RESPOSTA ($Agente, ok=$($r.ok)) ==="
  Log ($r.texto -replace '__EXIT__=\-?\d+','')
}

'publicar' {
  if ($Filtro -notmatch '^\d{8}-\d{2}-[a-z0-9-]+$') { Log "Filtro invalido: $Filtro"; break }
  if ((StatusFicha $Filtro) -ne 'pass') { Avisar 'publicacao recusada' "$Filtro nao esta com QA PASS."; break }
  $coord = AgentesDoPapel 'coordenador' | Select-Object -First 1
  if (-not $coord -or (Prop $coord 'ferramenta') -ne 'claude') { Avisar 'publicacao recusada' 'Para publicar, o Coordenador ativo precisa usar o Claude (e o unico que bloqueia as ferramentas proibidas).'; break }
  Log "=== PUBLICAR $Filtro (aprovado pelo usuario no painel em $(Get-Date -Format 'yyyy-MM-dd HH:mm')) ==="
  $ficha = Join-Path $Repo "filtros\$Filtro\ficha.md"
  Add-Content -Path $ficha -Encoding UTF8 -Value "`n- Poco C75: testado e aprovado pelo usuario em $(Get-Date -Format 'yyyy-MM-dd HH:mm') (botao Aprovar e publicar do painel)"
  $r = Coordenador ("O USUARIO APROVOU A PUBLICACAO de UM filtro: $Filtro. Publique somente este filtro, seguindo knowledge/06-publicacao.md (confira nome, icone, hint e texto em ingles antes). " +
    "Use effect_publish apenas para $Filtro. Nao publique, submeta ou altere nenhum outro filtro. Depois, registre em catalogo/registro-filtros.md e escreva na ficha filtros/$Filtro/ficha.md uma linha 'Status: publicado em <data>' com o retorno da publicacao. Se algo impedir, nao force: escreva o motivo na ficha.") 30 @('effect_publish','effect_submit')
  if ($r.ok -and (StatusFicha $Filtro) -eq 'fechado') { Avisar 'publicado' "$Filtro foi enviado para publicacao." }
  else { Avisar 'publicacao' "Confira a ficha de ${Filtro}: a publicacao nao foi confirmada." }
}

'qr' {
  if ($Filtro -notmatch '^\d{8}-\d{2}-[a-z0-9-]+$') { Log "Filtro invalido"; break }
  $m = (Get-Content $Motor -Raw -Encoding UTF8).Trim()
  if ($m -notmatch '^LIVRE') { Avisar 'motor ocupado' "O motor esta em uso ($m). Tente gerar o QR depois."; break }
  Log "=== QR ${Filtro} ==="
  $qr = Join-Path $Repo "filtros\$Filtro\assets\qr_preview.png"
  $tarefa = "Gere a previa para TikTok do filtro ja construido em filtros/$Filtro/projeto (abra o projeto pelo ehai, NAO altere a cena nem o script). Salve a imagem do QR code em filtros/$Filtro/assets/qr_preview.png e escreva o ID da previa na ficha filtros/$Filtro/ficha.md numa linha 'Preview TikTok: <id>'. Nao publique. Ao terminar, responda: QR PRONTO: $Filtro"
  MotorSet "Coordenador $Ponto $Filtro $Ponto QR $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
  try {
    $r = Coordenador $tarefa 20
    if (-not (Test-Path $qr)) {
      $cons = AgentesDoPapel 'construtor' | Select-Object -First 1
      if ($cons) {
        Log "Coordenador nao salvou o QR; tentando $($cons.nome)."
        MotorSet "$($cons.nome) $Ponto $Filtro $Ponto QR $(Get-Date -Format 'yyyy-MM-dd HH:mm')"
        $r = RodarAgente $cons $tarefa 20
      }
    }
  } finally { MotorSet 'LIVRE' }
  if (Test-Path $qr) { Avisar 'QR pronto' "QR de $Filtro salvo." } else { Avisar 'QR' "Nao consegui gerar o QR de $Filtro. Veja Execucoes." }
}

'qa' {
  if ($Filtro -notmatch '^\d{8}-\d{2}-[a-z0-9-]+$') { Log "Filtro invalido"; break }
  Log "=== QA $Filtro (pedido no painel) ==="
  $qa = Coordenador "ETAPA 4 - REVISAO E QA de ${Filtro} (o usuario pediu para refazer o QA no painel): confira diff, script e evidencias; siga .claude/commands/checar.md (agente eh-qa, knowledge/04, 05, 06). Na ficha filtros/$Filtro/ficha.md, troque a linha 'QA:' anterior (se existir) por uma linha 'QA: PASS' ou 'QA: FALHOU: <motivo>'. Nao construa nem altere a cena. Poco C75 fica pendente."
  Log "QA de $Filtro -> $(StatusFicha $Filtro)"
  if ((StatusFicha $Filtro) -eq 'pass') { Avisar 'QA aprovado' "$Filtro esta pronto para teste." } else { Avisar 'QA' "Veja a ficha de $Filtro." }
}

'semanal' {
  Log "=== SEMANAL ==="
  $ra = @{ ok = $false }
  if ($GratisPrimeiro) { $ra = Auxiliar "Rode a rotina semanal de desempenho descrita em desempenho/rotina-semanal-desempenho-filtros.md e escreva o relatorio no arquivo que ela indica (ou em desempenho/relatorio-semanal-$Hoje.md). Use so dados que existem nos arquivos; nao invente numeros. Nao edite outros arquivos." $OpenCodeModeloForte 25 }
  if (-not $ra.ok) { Coordenador "Rode a rotina semanal de desempenho em desempenho/rotina-semanal-desempenho-filtros.md. Somente leitura e relatorio." | Out-Null }
  Avisar 'semanal' 'Relatorio semanal de desempenho concluido.'
}
}
}
catch { Log "ERRO: $_"; Avisar 'erro' "$_" }
finally { if ($Etapa -notin @('teste','comando','publicar','qr','qa')) { Remove-Item $Trava -ErrorAction SilentlyContinue } ; Log "Fim ($Etapa)." }
