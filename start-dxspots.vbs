' Spot On launcher: starts the server with no console window, then opens the dashboard.
' Works from wherever this folder lives; nothing here is tied to one user or path.
Option Explicit

Const DEFAULT_PORT     = "3000"   ' same default as server.js; set SPOTON_PORT to change both
Const PORT_FREE_WAIT_MS = 750     ' time for the old server's port to be released
Const SERVER_START_MS   = 1500    ' time for the new server to begin listening

Dim shell, fso, port, stopOldServer
Set shell = CreateObject("WScript.Shell")
Set fso   = CreateObject("Scripting.FileSystemObject")
shell.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)

port = shell.ExpandEnvironmentStrings("%SPOTON_PORT%")
If port = "%SPOTON_PORT%" Or Not IsNumeric(port) Then port = DEFAULT_PORT

' Stop a Spot On server left running from last time. Only the Node process that is listening
' on our port is stopped - other Node programs on this PC are left alone.
stopOldServer = "powershell -NoProfile -NonInteractive -Command " & _
  """Get-NetTCPConnection -LocalPort " & port & " -State Listen -ErrorAction SilentlyContinue | " & _
  "ForEach-Object { Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue } | " & _
  "Where-Object { $_.ProcessName -eq 'node' } | Stop-Process -Force"""
shell.Run stopOldServer, 0, True
WScript.Sleep PORT_FREE_WAIT_MS

' Start the server (hidden window)
shell.Run "node server.js", 0, False
WScript.Sleep SERVER_START_MS

' Open the dashboard in the default browser
shell.Run "http://localhost:" & port, 1, False
