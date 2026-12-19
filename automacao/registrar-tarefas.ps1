# Registra as 3 tarefas no Agendador de Tarefas do Windows (usuario atual).
# Rodar UMA vez:  powershell -ExecutionPolicy Bypass -File D:\filtro_ttk\automacao\registrar-tarefas.ps1
# Para remover:   powershell -ExecutionPolicy Bypass -File D:\filtro_ttk\automacao\registrar-tarefas.ps1 -Remover
param([switch]$Remover)
$script = Join-Path $PSScriptRoot 'fabrica.ps1'
$tarefas = @(
  @{ Nome='Fabrica 08h - Radar e lote';           Etapa='manha';      Gatilho=(New-ScheduledTaskTrigger -Daily -At '08:00') },
  @{ Nome='Fabrica 09h - Construcao QA fechamento'; Etapa='construcao'; Gatilho=(New-ScheduledTaskTrigger -Daily -At '09:00') },
  @{ Nome='Fabrica seg 07h30 - Desempenho';        Etapa='semanal';    Gatilho=(New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At '07:30') }
)
foreach ($t in $tarefas) {
  if ($Remover) { Unregister-ScheduledTask -TaskName $t.Nome -Confirm:$false -ErrorAction SilentlyContinue; Write-Host "Removida: $($t.Nome)"; continue }
  $acao = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$script`" -Etapa $($t.Etapa)" -WorkingDirectory 'D:\filtro_ttk'
  $conf = New-ScheduledTaskSettingsSet -StartWhenAvailable -WakeToRun -ExecutionTimeLimit (New-TimeSpan -Hours 8) -MultipleInstances IgnoreNew
  $quem = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $t.Nome -Action $acao -Trigger $t.Gatilho -Settings $conf -Principal $quem -Force | Out-Null
  Write-Host "Registrada: $($t.Nome)"
}
