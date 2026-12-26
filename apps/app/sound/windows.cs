// Captura o som de programas escolhidos, um por um, e entrega tudo misturado.
// O KINO compila este arquivo na primeira transmissão com o csc.exe que vem no Windows (C# 5).
//
// Uso: programa.exe <pid do KINO>
// Entrada: uma linha por escolha, com os programas ligados separados por TAB.
// Saída, em blocos [tipo: 1 byte][tamanho: 4 bytes][conteúdo]:
//   1: lista de programas com som, em JSON
//   2: 10 ms de som, float de 32 bits, estéreo, 48 kHz
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
class DeviceEnumerator { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceEnumerator {
    void EnumAudioEndpoints(int flow, int state, out IMMDeviceCollection devices);
}

[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDeviceCollection {
    void GetCount(out int count);
    void Item(int index, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IMMDevice {
    void Activate([In] ref Guid iid, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object result);
}

[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionManager2 {
    void GetAudioSessionControl(IntPtr session, int flags, out IntPtr control);
    void GetSimpleAudioVolume(IntPtr session, int flags, out IntPtr volume);
    void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
}

[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionEnumerator {
    void GetCount(out int count);
    void GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
}

[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioSessionControl2 {
    void GetState(out int state);
    void GetDisplayName(out IntPtr name);
    void SetDisplayName(IntPtr name, IntPtr context);
    void GetIconPath(out IntPtr path);
    void SetIconPath(IntPtr path, IntPtr context);
    void GetGroupingParam(out Guid group);
    void SetGroupingParam(IntPtr group, IntPtr context);
    void RegisterAudioSessionNotification(IntPtr events);
    void UnregisterAudioSessionNotification(IntPtr events);
    void GetSessionIdentifier(out IntPtr id);
    void GetSessionInstanceIdentifier(out IntPtr id);
    [PreserveSig] int GetProcessId(out uint pid);
    [PreserveSig] int IsSystemSoundsSession();
}

[ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioMeterInformation {
    void GetPeakValue(out float peak);
}

[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient {
    void Initialize(int mode, uint flags, long duration, long period, IntPtr format, IntPtr session);
    void GetBufferSize(out uint frames);
    void GetStreamLatency(out long latency);
    void GetCurrentPadding(out uint frames);
    void IsFormatSupported(int mode, IntPtr format, out IntPtr closest);
    void GetMixFormat(out IntPtr format);
    void GetDevicePeriod(out long normal, out long minimum);
    void Start();
    void Stop();
    void Reset();
    void SetEventHandle(IntPtr handle);
    void GetService([In] ref Guid iid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioCaptureClient {
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong device, out ulong clock);
    void ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceAsyncOperation {
    void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IActivateAudioInterfaceCompletionHandler {
    void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

[ComImport, Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAgileObject { }

class Activation : IActivateAudioInterfaceCompletionHandler, IAgileObject {
    public readonly ManualResetEvent Done = new ManualResetEvent(false);
    public void ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation) { Done.Set(); }
}

static class Native {
    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    public static extern void ActivateAudioInterfaceAsync([MarshalAs(UnmanagedType.LPWStr)] string path, [In] ref Guid iid, IntPtr parameters, IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation operation);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct ProcessEntry {
        public uint size, usage, pid;
        public IntPtr heap;
        public uint module, threads, parent;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string file;
    }
    [DllImport("kernel32.dll")] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder path, ref uint size);
    [DllImport("kernel32.dll")] public static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
}

/// O som de um programa e dos processos que ele abriu.
class Capture {
    const int Channels = 2;
    // O bastante para cobrir os atrasos do sistema sem o som ficar para trás da imagem.
    const int Prebuffer = 960 * Channels, Limit = 9600 * Channels;

    readonly float[] ring = new float[48000 * Channels];
    readonly object gate = new object();
    int read, count;
    bool flowing;
    volatile bool stopped;
    public volatile bool Failed;

    public Capture(uint pid) {
        var thread = new Thread(() => {
            try { Run(pid); }
            catch (Exception error) { if (!stopped) Console.Error.WriteLine("captura " + pid + ": " + error.Message); }
            Failed = !stopped;
        });
        thread.IsBackground = true;
        thread.Priority = ThreadPriority.Highest;
        thread.Start();
    }

    public void Stop() { stopped = true; }

    static IAudioClient Open(uint pid) {
        // AUDIOCLIENT_ACTIVATION_PARAMS: captura do processo, incluindo os filhos dele.
        IntPtr blob = Marshal.AllocHGlobal(12), variant = Marshal.AllocHGlobal(24);
        try {
            Marshal.WriteInt32(blob, 0, 1);
            Marshal.WriteInt32(blob, 4, (int)pid);
            Marshal.WriteInt32(blob, 8, 0);
            for (int i = 0; i < 24; i += 4) Marshal.WriteInt32(variant, i, 0);
            Marshal.WriteInt16(variant, 0, 65); // VT_BLOB
            Marshal.WriteInt32(variant, 8, 12);
            Marshal.WriteIntPtr(variant, IntPtr.Size == 8 ? 16 : 12, blob);
            var iid = typeof(IAudioClient).GUID;
            var activation = new Activation();
            IActivateAudioInterfaceAsyncOperation operation;
            Native.ActivateAudioInterfaceAsync("VAD\\Process_Loopback", ref iid, variant, activation, out operation);
            if (!activation.Done.WaitOne(5000)) throw new TimeoutException("o Windows não respondeu");
            int result;
            object client;
            operation.GetActivateResult(out result, out client);
            Marshal.ThrowExceptionForHR(result);
            return (IAudioClient)client;
        } finally {
            Marshal.FreeHGlobal(variant);
            Marshal.FreeHGlobal(blob);
        }
    }

    void Run(uint pid) {
        var client = Open(pid);
        IntPtr format = Marshal.AllocHGlobal(18);
        Marshal.WriteInt16(format, 0, 3); // WAVE_FORMAT_IEEE_FLOAT
        Marshal.WriteInt16(format, 2, Channels);
        Marshal.WriteInt32(format, 4, 48000);
        Marshal.WriteInt32(format, 8, 48000 * Channels * 4);
        Marshal.WriteInt16(format, 12, Channels * 4);
        Marshal.WriteInt16(format, 14, 32);
        Marshal.WriteInt16(format, 16, 0);
        // LOOPBACK | EVENTCALLBACK | AUTOCONVERTPCM | SRC_DEFAULT_QUALITY
        client.Initialize(0, 0x00020000 | 0x00040000 | 0x80000000 | 0x08000000, 200000, 0, format, IntPtr.Zero);
        Marshal.FreeHGlobal(format);
        using (var ready = new AutoResetEvent(false)) {
            client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
            var iid = typeof(IAudioCaptureClient).GUID;
            object service;
            client.GetService(ref iid, out service);
            var capture = (IAudioCaptureClient)service;
            client.Start();
            var block = new float[4800 * Channels];
            while (!stopped) {
                ready.WaitOne(200);
                uint frames;
                while (!stopped) {
                    Marshal.ThrowExceptionForHR(capture.GetNextPacketSize(out frames));
                    if (frames == 0) break;
                    IntPtr data;
                    uint flags;
                    ulong device, clock;
                    Marshal.ThrowExceptionForHR(capture.GetBuffer(out data, out frames, out flags, out device, out clock));
                    int samples = (int)frames * Channels;
                    if (block.Length < samples) block = new float[samples];
                    if ((flags & 2) != 0) Array.Clear(block, 0, samples);
                    else Marshal.Copy(data, block, 0, samples);
                    capture.ReleaseBuffer(frames);
                    Write(block, samples);
                }
            }
            client.Stop();
        }
    }

    void Write(float[] block, int samples) {
        lock (gate) {
            for (int i = 0; i < samples; i++) ring[(read + count + i) % ring.Length] = block[i];
            count += samples;
            if (count <= Limit) return;
            read = (read + count - Prebuffer) % ring.Length;
            count = Prebuffer;
        }
    }

    public void MixInto(float[] mix) {
        lock (gate) {
            if (!flowing && count < Prebuffer) return;
            flowing = count >= mix.Length;
            int samples = Math.Min(count, mix.Length);
            for (int i = 0; i < samples; i++) mix[i] += ring[(read + i) % ring.Length];
            read = (read + samples) % ring.Length;
            count -= samples;
        }
    }
}

/// Um programa com som. Navegadores e o Discord, por exemplo, usam vários processos.
class App {
    public string Key, Name;
    public readonly HashSet<uint> Pids = new HashSet<uint>();
    public float Level;
    public bool Active, Blocked;
}

static class Program {
    static readonly Stream Output = Console.OpenStandardOutput();
    static readonly Dictionary<uint, Capture> Captures = new Dictionary<uint, Capture>();
    static readonly Dictionary<string, string> Names = new Dictionary<string, string>();
    static HashSet<string> chosen = new HashSet<string>();
    static uint kino;

    [MTAThread]
    static void Main(string[] args) {
        kino = uint.Parse(args[0]);
        var changed = new AutoResetEvent(true);
        var input = new Thread(() => {
            var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string line;
            while ((line = reader.ReadLine()) != null) {
                chosen = new HashSet<string>(line.Split(new[] { '\t' }, StringSplitOptions.RemoveEmptyEntries));
                changed.Set();
            }
            // O KINO fechou.
            Environment.Exit(0);
        });
        input.IsBackground = true;
        input.Start();
        var mixer = new Thread(Mix);
        mixer.IsBackground = true;
        mixer.Priority = ThreadPriority.Highest;
        mixer.Start();
        for (;;) {
            try { Refresh(); }
            catch (Exception error) { Console.Error.WriteLine("lista: " + error.Message); }
            changed.WaitOne(500);
        }
    }

    static void Mix() {
        const int Frames = 480;
        var mix = new float[Frames * 2];
        var bytes = new byte[mix.Length * 4];
        var clock = Stopwatch.StartNew();
        long sent = 0;
        for (;;) {
            long due = clock.ElapsedMilliseconds / 10;
            // Depois de o computador dormir, recomeça em vez de despejar o atraso.
            if (due - sent > 50) sent = due;
            for (; sent < due; sent++) {
                Capture[] sources;
                lock (Captures) {
                    sources = new Capture[Captures.Count];
                    Captures.Values.CopyTo(sources, 0);
                }
                if (sources.Length == 0) continue;
                Array.Clear(mix, 0, mix.Length);
                foreach (var source in sources) source.MixInto(mix);
                for (int i = 0; i < mix.Length; i++) mix[i] = Math.Max(-1, Math.Min(1, mix[i]));
                Buffer.BlockCopy(mix, 0, bytes, 0, bytes.Length);
                Send(2, bytes);
            }
            Thread.Sleep(4);
        }
    }

    static void Send(byte type, byte[] content) {
        try {
            lock (Output) {
                Output.WriteByte(type);
                Output.Write(BitConverter.GetBytes(content.Length), 0, 4);
                Output.Write(content, 0, content.Length);
                Output.Flush();
            }
        } catch (IOException) { Environment.Exit(0); }
    }

    static void Refresh() {
        var parents = Parents();
        var apps = Sessions(parents);
        var wanted = new HashSet<uint>();
        var quiet = new HashSet<uint>();
        quiet.Add(kino);
        foreach (var app in apps.Values) (chosen.Contains(app.Key) ? wanted : quiet).UnionWith(app.Pids);
        var targets = new HashSet<uint>();
        foreach (var app in apps.Values) {
            foreach (var pid in app.Pids) {
                // O Windows captura o programa junto com os que ele abriu. Se um deles está desligado, é melhor não capturar nenhum.
                bool mixed = false;
                foreach (var other in quiet) mixed |= other != pid && Under(other, pid, parents);
                if (mixed) { app.Blocked = true; continue; }
                if (!wanted.Contains(pid)) continue;
                bool covered = false;
                foreach (var other in wanted) covered |= other != pid && Under(pid, other, parents) && !Holds(other, quiet, parents);
                if (!covered) targets.Add(pid);
            }
        }
        lock (Captures) {
            foreach (var pid in new List<uint>(Captures.Keys)) {
                if (targets.Contains(pid) && !Captures[pid].Failed) continue;
                Captures[pid].Stop();
                Captures.Remove(pid);
            }
            foreach (var pid in targets) if (!Captures.ContainsKey(pid)) Captures.Add(pid, new Capture(pid));
        }
        var json = new StringBuilder("[");
        foreach (var app in apps.Values) {
            if (json.Length > 1) json.Append(',');
            json.Append("{\"key\":").Append(Quote(app.Key)).Append(",\"name\":").Append(Quote(app.Name));
            json.Append(",\"level\":").Append(app.Level.ToString("0.####", CultureInfo.InvariantCulture));
            json.Append(",\"active\":").Append(app.Active ? "true" : "false");
            json.Append(",\"blocked\":").Append(app.Blocked ? "true" : "false").Append('}');
        }
        Send(1, Encoding.UTF8.GetBytes(json.Append(']').ToString()));
    }

    static bool Holds(uint pid, HashSet<uint> others, Dictionary<uint, uint> parents) {
        foreach (var other in others) if (other != pid && Under(other, pid, parents)) return true;
        return false;
    }

    static bool Under(uint pid, uint ancestor, Dictionary<uint, uint> parents) {
        for (int depth = 0; depth < 32; depth++) {
            uint parent;
            if (!parents.TryGetValue(pid, out parent) || parent == 0) return false;
            // O número de um processo encerrado pode ser reaproveitado: pai mais novo que o filho não é pai.
            if (Created(parent) > Created(pid)) return false;
            if (parent == ancestor) return true;
            pid = parent;
        }
        return false;
    }

    static long Created(uint pid) {
        IntPtr process = Native.OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return 0;
        long created, exited, kernel, user;
        Native.GetProcessTimes(process, out created, out exited, out kernel, out user);
        Native.CloseHandle(process);
        return created;
    }

    static Dictionary<uint, uint> Parents() {
        var parents = new Dictionary<uint, uint>();
        IntPtr snapshot = Native.CreateToolhelp32Snapshot(2, 0);
        var entry = new Native.ProcessEntry();
        entry.size = (uint)Marshal.SizeOf(typeof(Native.ProcessEntry));
        for (bool more = Native.Process32FirstW(snapshot, ref entry); more; more = Native.Process32NextW(snapshot, ref entry)) parents[entry.pid] = entry.parent;
        Native.CloseHandle(snapshot);
        return parents;
    }

    static Dictionary<string, App> Sessions(Dictionary<uint, uint> parents) {
        var apps = new Dictionary<string, App>();
        var enumerator = (IMMDeviceEnumerator)new DeviceEnumerator();
        IMMDeviceCollection devices;
        enumerator.EnumAudioEndpoints(0, 1, out devices);
        int deviceCount;
        devices.GetCount(out deviceCount);
        for (int d = 0; d < deviceCount; d++) {
            IMMDevice device;
            devices.Item(d, out device);
            object manager = null;
            IAudioSessionEnumerator sessions = null;
            try {
                var iid = typeof(IAudioSessionManager2).GUID;
                device.Activate(ref iid, 23, IntPtr.Zero, out manager);
                ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions);
                int count;
                sessions.GetCount(out count);
                for (int s = 0; s < count; s++) {
                    object session;
                    sessions.GetSession(s, out session);
                    try { Add(apps, session, parents); }
                    finally { Marshal.ReleaseComObject(session); }
                }
            } catch (COMException) {
                // Um aparelho de som desligado no meio da leitura.
            } finally {
                if (sessions != null) Marshal.ReleaseComObject(sessions);
                if (manager != null) Marshal.ReleaseComObject(manager);
                Marshal.ReleaseComObject(device);
            }
        }
        Marshal.ReleaseComObject(devices);
        Marshal.ReleaseComObject(enumerator);
        return apps;
    }

    static void Add(Dictionary<string, App> apps, object session, Dictionary<uint, uint> parents) {
        var control = (IAudioSessionControl2)session;
        int state;
        control.GetState(out state);
        uint pid;
        control.GetProcessId(out pid);
        if (state == 2 || pid == 0 || control.IsSystemSoundsSession() == 0) return;
        if (pid == kino || Under(pid, kino, parents)) return;
        string path = PathOf(pid);
        if (path == null) return;
        string key = path.ToLowerInvariant();
        App app;
        if (!apps.TryGetValue(key, out app)) apps.Add(key, app = new App { Key = key, Name = NameOf(path) });
        app.Pids.Add(pid);
        app.Active |= state == 1;
        float peak;
        ((IAudioMeterInformation)session).GetPeakValue(out peak);
        app.Level = Math.Max(app.Level, peak);
    }

    static string PathOf(uint pid) {
        IntPtr process = Native.OpenProcess(0x1000, false, pid);
        if (process == IntPtr.Zero) return null;
        var path = new StringBuilder(1024);
        uint size = (uint)path.Capacity;
        bool found = Native.QueryFullProcessImageNameW(process, 0, path, ref size);
        Native.CloseHandle(process);
        return found ? path.ToString() : null;
    }

    static string NameOf(string path) {
        string name;
        if (Names.TryGetValue(path, out name)) return name;
        try { name = FileVersionInfo.GetVersionInfo(path).FileDescription; } catch (IOException) { }
        if (string.IsNullOrWhiteSpace(name)) name = Path.GetFileNameWithoutExtension(path);
        return Names[path] = name.Trim();
    }

    static string Quote(string text) {
        var quoted = new StringBuilder("\"");
        foreach (char c in text) {
            if (c == '"' || c == '\\') quoted.Append('\\').Append(c);
            else if (c < ' ') quoted.Append(' ');
            else quoted.Append(c);
        }
        return quoted.Append('"').ToString();
    }
}
