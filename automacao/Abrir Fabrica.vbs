' Abre o painel da Fabrica sem precisar do .exe (usa o Node instalado).
Set sh = CreateObject("WScript.Shell")
pasta = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.Run "cmd /c """ & pasta & "\painel\abrir-painel.cmd""", 7, False
