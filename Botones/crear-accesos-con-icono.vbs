' OPCIONAL. Convierte los nueve .vbs en accesos .lnk con el icono del programa.
' Solo si te molesta el icono generico. Los .vbs ya funcionan solos sin esto.
Option Explicit
Dim fso, sh, base, icono, nombres, i, lnk, n
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh  = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)

icono = fso.BuildPath(fso.BuildPath(base, ".."), "Lanzador\icono.ico")
If Not fso.FileExists(icono) Then icono = ""

nombres = Array("TEAMFIGHTS", "AUTOMATICO", "MAPA abrir-cerrar", _
                "replay_10", "replay_30", "replay_45", "replay_60", _
                "BUFFER probar", "COMPROBAR OBS")

For i = 0 To UBound(nombres)
  n = fso.BuildPath(base, nombres(i) & ".vbs")
  If fso.FileExists(n) Then
    Set lnk = sh.CreateShortcut(fso.BuildPath(base, nombres(i) & ".lnk"))
    lnk.TargetPath  = "wscript.exe"
    lnk.Arguments   = """" & n & """"
    lnk.WindowStyle = 7
    If icono <> "" Then lnk.IconLocation = icono & ",0"
    lnk.Save
  End If
Next

MsgBox "Accesos con icono creados en:" & vbCrLf & base, 64, "SyB3D"
