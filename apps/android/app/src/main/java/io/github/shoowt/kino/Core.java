package io.github.shoowt.kino;

import android.app.UiModeManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * O motor do KINO, um por processo: põe o Node para rodar e troca mensagens com ele. Continua vivo quando a
 * tela fecha, e a tela seguinte se liga de novo a ele.
 */
final class Core {
    static final String TAG = "KINO";
    /** Sempre a mesma, para as preferências das telas não se perderem; só muda se outro aplicativo a estiver usando. */
    private static final int PORT = 47820;
    private static Core instance;

    /** A tela aberta. Todos os métodos chegam na linha principal. */
    interface Screen {
        void onReady();

        void onCommand(JSONObject command) throws JSONException;
    }

    final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService sender = Executors.newSingleThreadExecutor();
    private final ExecutorService players = Executors.newSingleThreadExecutor();
    private final AudioManager audio;
    private AudioFocusRequest focus;
    private String base;
    private final CountDownLatch opened = new CountDownLatch(1);
    private volatile boolean ready;
    private Screen screen;
    /** O último pedido de cada tipo, para uma tela nova continuar de onde a anterior parou. */
    private final java.util.LinkedHashMap<String, JSONObject> last = new java.util.LinkedHashMap<>();
    private boolean pausedByCall;

    static synchronized Core get(Context context) {
        if (instance == null) instance = new Core(context.getApplicationContext());
        return instance;
    }

    private Core(Context context) {
        this.context = context;
        audio = context.getSystemService(AudioManager.class);
        new Thread(null, this::start, "motor", 8 * 1024 * 1024).start();
        context.registerReceiver(new BroadcastReceiver() {
            @Override
            public void onReceive(Context ignored, Intent intent) {
                // O fone foi tirado: o som não passa sozinho para o alto-falante.
                send("pause");
            }
        }, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
    }

    /* ---------- partida ---------- */

    private void start() {
        try {
            File home = new File(context.getFilesDir(), "kino");
            unpack(home);
            int port = freePort();
            byte[] random = new byte[24];
            new SecureRandom().nextBytes(random);
            StringBuilder key = new StringBuilder();
            for (byte b : random) key.append(String.format("%02x", b));
            base = "http://127.0.0.1:" + port + "/" + key + "/";
            File data = new File(context.getFilesDir(), "dados");
            File cache = context.getCacheDir();
            for (File old : list(cache)) if (old.getName().startsWith("kino-")) erase(old);
            String[] settings = {
                "KINO_KEY=" + key, "KINO_PORT=" + port, "KINO_WEB=" + new File(home, "web"), "KINO_FILES=" + context.getFilesDir(),
                "KINO_DATA_DIR=" + data, "HOME=" + context.getFilesDir(), "TMPDIR=" + cache, "KINO_STREAM_PORT=0",
                "KINO_TV=" + (isTv(context) ? "1" : ""),
            };
            new Thread(this::listen, "mensagens").start();
            int code = Native.runNode(new String[] {"node", "--no-deprecation", new File(home, "main.cjs").getPath()}, settings);
            Log.e(TAG, "O motor terminou com o código " + code);
        } catch (IOException | PackageManager.NameNotFoundException err) {
            Log.e(TAG, "O motor não abriu", err);
        }
    }

    /** O Node lê arquivos comuns: na primeira vez e depois de cada atualização, copia os do instalador. */
    private void unpack(File home) throws IOException, PackageManager.NameNotFoundException {
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        String version = info.versionName + "-" + info.lastUpdateTime;
        SharedPreferences saved = context.getSharedPreferences("kino", Context.MODE_PRIVATE);
        if (version.equals(saved.getString("arquivos", null)) && home.isDirectory()) return;
        erase(home);
        copyAssets("kino", home);
        File fonts = new File(context.getFilesDir(), "mpv");
        if (!fonts.isDirectory() && !fonts.mkdirs()) throw new IOException("Sem espaço para preparar o KINO.");
        // A letra das legendas: o mpv não enxerga as fontes do Android sozinho.
        File roboto = new File("/system/fonts/Roboto-Regular.ttf");
        File subtitles = new File(fonts, "subfont.ttf");
        if (roboto.exists() && !subtitles.exists()) Files.copy(roboto.toPath(), subtitles.toPath());
        saved.edit().putString("arquivos", version).apply();
    }

    private void copyAssets(String from, File to) throws IOException {
        String[] names = context.getAssets().list(from);
        if (names != null && names.length > 0) {
            if (!to.isDirectory() && !to.mkdirs()) throw new IOException("Sem espaço para preparar o KINO.");
            for (String name : names) copyAssets(from + "/" + name, new File(to, name));
            return;
        }
        try (InputStream input = context.getAssets().open(from); OutputStream output = new FileOutputStream(to)) {
            byte[] block = new byte[64 * 1024];
            for (int read; (read = input.read(block)) > 0; ) output.write(block, 0, read);
        }
    }

    /** Aparelho ligado a uma TV: usado de longe, com controle remoto. */
    static boolean isTv(Context context) {
        UiModeManager mode = context.getSystemService(UiModeManager.class);
        PackageManager features = context.getPackageManager();
        return mode.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION
            || features.hasSystemFeature(PackageManager.FEATURE_LEANBACK)
            || !features.hasSystemFeature(PackageManager.FEATURE_TOUCHSCREEN);
    }

    private static File[] list(File dir) {
        File[] files = dir.listFiles();
        return files == null ? new File[0] : files;
    }

    private static void erase(File file) {
        if (file.isDirectory()) for (File child : list(file)) erase(child);
        if (file.exists() && !file.delete()) Log.w(TAG, "Não foi possível apagar " + file);
    }

    private static int freePort() throws IOException {
        InetAddress local = InetAddress.getByName("127.0.0.1");
        try (ServerSocket socket = new ServerSocket(PORT, 1, local)) {
            return socket.getLocalPort();
        } catch (IOException taken) {
            try (ServerSocket socket = new ServerSocket(0, 1, local)) {
                return socket.getLocalPort();
            }
        }
    }

    /* ---------- mensagens ---------- */

    String page(String name) {
        return base + name;
    }

    boolean owns(String url) {
        return base != null && url.startsWith(base);
    }

    void attach(Screen next) {
        screen = next;
        if (!ready) return;
        next.onReady();
        for (JSONObject command : new ArrayList<>(last.values())) deliver(command);
    }

    void detach(Screen old) {
        if (screen == old) screen = null;
    }

    /** Lê os pedidos do motor, um por linha, enquanto ele viver. */
    private void listen() {
        for (;;) {
            try {
                HttpURLConnection connection = (HttpURLConnection) new URL(base + "native").openConnection();
                connection.setConnectTimeout(2_000);
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                    main.post(this::becameReady);
                    for (String line; (line = reader.readLine()) != null; ) {
                        if (line.isEmpty()) continue;
                        JSONObject command = new JSONObject(line);
                        main.post(() -> handle(command));
                    }
                }
            } catch (IOException waiting) {
                // O motor ainda está abrindo.
            } catch (JSONException err) {
                Log.e(TAG, "Mensagem inválida do motor", err);
            }
            try {
                Thread.sleep(ready ? 500 : 60);
            } catch (InterruptedException stopped) {
                return;
            }
        }
    }

    private void becameReady() {
        if (ready) return;
        ready = true;
        opened.countDown();
        if (screen != null) screen.onReady();
    }

    void send(String event, Object... fields) {
        JSONObject message = new JSONObject();
        try {
            message.put("event", event);
            for (int i = 0; i < fields.length; i += 2) message.put((String) fields[i], fields[i + 1]);
        } catch (JSONException impossible) {
            throw new IllegalArgumentException(impossible);
        }
        sender.execute(() -> {
            try {
                opened.await();
                HttpURLConnection connection = (HttpURLConnection) new URL(base + "native").openConnection();
                connection.setDoOutput(true);
                connection.setConnectTimeout(2_000);
                connection.setReadTimeout(5_000);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(message.toString().getBytes(StandardCharsets.UTF_8));
                }
                if (connection.getResponseCode() != 204) Log.w(TAG, "O motor recusou " + event);
                try (InputStream rest = connection.getInputStream()) {
                    while (rest.read() >= 0) { /* libera a conexão */ }
                }
            } catch (InterruptedException stopped) {
                Thread.currentThread().interrupt();
            } catch (IOException err) {
                Log.w(TAG, "O motor não recebeu " + event + ": " + err.getMessage());
            }
        });
    }

    private void handle(JSONObject command) {
        try {
            String action = command.getString("do");
            switch (action) {
                case "mpv":
                    play(command.getInt("id"), command.getJSONArray("args"));
                    return;
                case "kill":
                    Native.quitMpv();
                    return;
                case "status":
                    PlaybackService.show(context, command);
                    holdAudio(command.getBoolean("playing"), command.getBoolean("ownSound"));
                    last.put(action, command);
                    break;
                case "attention":
                    PlaybackService.invite(context, command.getString("text"));
                    return;
                case "content":
                case "page":
                case "place":
                case "frame":
                    last.remove(action);
                    last.put(action, command);
                    break;
                default:
                    break;
            }
        } catch (JSONException err) {
            Log.e(TAG, "Pedido inválido do motor", err);
            return;
        }
        deliver(command);
    }

    private void deliver(JSONObject command) {
        if (screen == null) return;
        try {
            screen.onCommand(command);
        } catch (JSONException err) {
            Log.e(TAG, "Pedido inválido do motor", err);
        }
    }

    private void play(int id, JSONArray list) throws JSONException {
        List<String> arguments = new ArrayList<>();
        for (int i = 0; i < list.length(); i++) arguments.add(list.getString(i));
        players.execute(() -> send("mpv-exit", "id", id, "code", Native.runMpv(arguments.toArray(new String[0]))));
    }

    /* ---------- som ---------- */

    /** Enquanto toca, outros aplicativos param o som; uma ligação pausa o KINO, e ele continua depois dela. */
    private void holdAudio(boolean playing, boolean ownSound) {
        if (playing && ownSound && focus == null) {
            focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
                .setWillPauseWhenDucked(false)
                .setOnAudioFocusChangeListener(this::onAudioFocus, main)
                .build();
            audio.requestAudioFocus(focus);
        } else if (!ownSound && focus != null) {
            audio.abandonAudioFocusRequest(focus);
            focus = null;
            pausedByCall = false;
        }
    }

    private void onAudioFocus(int change) {
        if (change == AudioManager.AUDIOFOCUS_GAIN) {
            if (pausedByCall) send("play");
            pausedByCall = false;
        } else if (change == AudioManager.AUDIOFOCUS_LOSS || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) {
            JSONObject status = last.get("status");
            pausedByCall = change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT && status != null && status.optBoolean("playing");
            send("pause");
            if (change == AudioManager.AUDIOFOCUS_LOSS) focus = null;
        }
    }
}
