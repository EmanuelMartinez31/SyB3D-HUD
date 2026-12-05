using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Auxiliar nativo para Windows. No lee memoria ni modifica archivos del juego.
// Node lo compila con .NET Framework y el OCR se hace en recognize.js.
internal static class SyBVision
{
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] private static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hWnd, int command);
    [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint count, INPUT[] inputs, int size);

    private const uint PW_CLIENTONLY = 1;
    private const uint PW_RENDERFULLCONTENT = 2;
    private const int SW_RESTORE = 9;
    private const ushort VK_X = 0x58;
    private const uint INPUT_KEYBOARD = 1;
    private const uint KEYEVENTF_KEYUP = 0x0002;

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort VirtualKey;
        public ushort ScanCode;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int X;
        public int Y;
        public uint MouseData;
        public uint Flags;
        public uint Time;
        public IntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT Mouse;
        [FieldOffset(0)] public KEYBDINPUT Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint Type;
        public INPUTUNION Union;
    }

    private sealed class GameWindow
    {
        public IntPtr Handle;
        public RECT Client;
        public int Width { get { return Client.Right - Client.Left; } }
        public int Height { get { return Client.Bottom - Client.Top; } }
    }

    private static void EnableDpiAwareness()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
        catch { try { SetProcessDPIAware(); } catch { } }
    }

    private static GameWindow FindGameWindow()
    {
        GameWindow best = null;
        EnumWindows(delegate(IntPtr handle, IntPtr unused)
        {
            if (!IsWindowVisible(handle)) return true;
            StringBuilder title = new StringBuilder(512);
            GetWindowText(handle, title, title.Capacity);
            string name = title.ToString();
            if (name.IndexOf("League of Legends", StringComparison.OrdinalIgnoreCase) < 0) return true;
            if (name.IndexOf("League Client", StringComparison.OrdinalIgnoreCase) >= 0) return true;
            RECT client;
            if (!GetClientRect(handle, out client)) return true;
            int width = client.Right - client.Left;
            int height = client.Bottom - client.Top;
            if (width < 640 || height < 360) return true;
            if (best != null && width * height <= best.Width * best.Height) return true;
            best = new GameWindow { Handle = handle, Client = client };
            return true;
        }, IntPtr.Zero);
        return best;
    }

    private static void ValidateFrame(Bitmap bitmap)
    {
        // PrintWindow puede devolver true y aun así entregar negro en un modo de
        // render no compatible. No se sustituye ese fallo por una captura de
        // escritorio que podría contener otra ventana.
        int min = 255;
        int max = 0;
        int stepX = Math.Max(1, bitmap.Width / 40);
        int stepY = Math.Max(1, bitmap.Height / 30);
        for (int y = 0; y < bitmap.Height; y += stepY)
        {
            for (int x = 0; x < bitmap.Width; x += stepX)
            {
                Color pixel = bitmap.GetPixel(x, y);
                int luminance = (pixel.R * 3 + pixel.G * 6 + pixel.B) / 10;
                min = Math.Min(min, luminance);
                max = Math.Max(max, luminance);
            }
        }
        if (max < 20 || max - min < 20)
            throw new InvalidOperationException("PrintWindow devolvió un fotograma negro o sin contenido. Usa LoL en ventana o bordeless y no lo minimices.");
    }

    private static void Capture(GameWindow game, string output)
    {
        if (IsIconic(game.Handle))
            throw new InvalidOperationException("La ventana de LoL está minimizada; restáurala para permitir PrintWindow. Puede quedar detrás de otras ventanas.");
        using (Bitmap bitmap = new Bitmap(game.Width, game.Height, PixelFormat.Format24bppRgb))
        {
            using (Graphics graphics = Graphics.FromImage(bitmap))
            {
                IntPtr hdc = graphics.GetHdc();
                bool printed;
                try { printed = PrintWindow(game.Handle, hdc, PW_CLIENTONLY | PW_RENDERFULLCONTENT); }
                finally { graphics.ReleaseHdc(hdc); }
                if (!printed) throw new InvalidOperationException("PrintWindow no pudo capturar el cliente de LoL; no se usará CopyFromScreen como respaldo.");
            }
            ValidateFrame(bitmap);
            bitmap.Save(output, ImageFormat.Bmp);
        }
    }

    private static int SendGoldChord(GameWindow game)
    {
        IntPtr previous = GetForegroundWindow();
        const string action = "cambiar automáticamente al modo oro";
        try
        {
            if (IsIconic(game.Handle)) ShowWindowAsync(game.Handle, SW_RESTORE);
            if (!SetForegroundWindow(game.Handle))
                throw new InvalidOperationException("Windows no permitió activar LoL para " + action + ".");
            Thread.Sleep(140);
            if (GetForegroundWindow() != game.Handle)
                throw new InvalidOperationException("LoL no quedó en primer plano; no se envió el atajo a otra aplicación.");

            INPUT[] inputs = new INPUT[2];
            inputs[0].Type = INPUT_KEYBOARD;
            inputs[0].Union.Keyboard.VirtualKey = VK_X;
            inputs[1].Type = INPUT_KEYBOARD;
            inputs[1].Union.Keyboard.VirtualKey = VK_X;
            inputs[1].Union.Keyboard.Flags = KEYEVENTF_KEYUP;
            uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (sent != inputs.Length) throw new InvalidOperationException("Windows no aceptó el atajo para " + action + " (código " + Marshal.GetLastWin32Error() + ").");
            Thread.Sleep(180);
            // Node confirma el modo oro en otro fotograma. Un SendInput
            // aceptado no equivale a un HUD modificado.
            return 0;
        }
        finally
        {
            if (previous != IntPtr.Zero && previous != game.Handle && IsWindow(previous))
            {
                try { SetForegroundWindow(previous); } catch { }
            }
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length < 1 || args.Length > 2) return 1;
        if (args.Length == 2 && args[1] != "--ensure-gold") return 1;
        string output = Path.GetFullPath(args[0]);
        string errorPath = output + ".error.txt";
        try
        {
            EnableDpiAwareness();
            GameWindow game = FindGameWindow();
            if (game == null)
            {
                File.WriteAllText(errorPath, "No se encontró la ventana del juego League of Legends.", Encoding.UTF8);
                return 2;
            }
            if (args.Length == 2) return SendGoldChord(game);
            Capture(game, output);
            if (File.Exists(errorPath)) File.Delete(errorPath);
            return 0;
        }
        catch (Exception error)
        {
            try { File.WriteAllText(errorPath, error.Message, Encoding.UTF8); } catch { }
            return 3;
        }
    }
}
