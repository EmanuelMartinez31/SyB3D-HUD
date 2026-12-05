' COMPROBAR OBS — SyB3D. Doble clic y hecho. No abre ninguna ventana.
Option Explicit
Dim h
On Error Resume Next
Set h = CreateObject("MSXML2.ServerXMLHTTP.6.0")
h.setTimeouts 2000, 2000, 15000, 60000
h.Open "GET", "http://127.0.0.1:3000/replay/comprobar", False
h.Send
If Err.Number <> 0 Then
  Err.Clear
  On Error GoTo 0
  MsgBox "SyB3D no responde en 127.0.0.1:3000." & vbCrLf & vbCrLf & _
         "Ejecuta iniciar.bat y vuelve a probar.", 16, "SyB3D"
End If
