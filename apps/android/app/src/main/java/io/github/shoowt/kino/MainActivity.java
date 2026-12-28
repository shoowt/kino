package io.github.shoowt.kino;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.KeyEvent;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup.LayoutParams;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;

/**
 * A tela do KINO, em camadas: a interface; sobre ela, na área do vídeo, a imagem do mpv ou a página do YouTube;
 * e, por cima, os controles transparentes. As duas de cima acompanham a área que a interface indica.
 */
public final class MainActivity extends Activity implements Core.Screen {
    private static final int PICK_IMAGE = 1;
    private static final int ASK_NOTICES = 2;
    private static final int PHONE_WIDTH = 600;
    private static final int BASE_COLOR = Color.rgb(12, 19, 21);

    private Core core;
    private FrameLayout root;
    private FrameLayout stage;
    private SurfaceView video;
    private WebView main;
    private WebView controls;
    private WebView page;
    private View fullPage;
    private ValueCallback<Uri[]> chosen;

    private String content = "none";
    private String pageUrl;
    private JSONObject box;
    private boolean fullscreen;
    private boolean askedNotices;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setBackgroundDrawable(null);
        WebView.setWebContentsDebuggingEnabled((getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        root = new FrameLayout(this);
        root.setBackgroundColor(BASE_COLOR);
        main = createWeb(true);
        main.setBackgroundColor(BASE_COLOR);
        root.addView(main, new FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));

        stage = new FrameLayout(this);
        stage.setVisibility(View.GONE);
        video = new SurfaceView(this);
        video.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override
            public void surfaceCreated(SurfaceHolder holder) {
                Native.setSurface(holder.getSurface());
            }

            @Override
            public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
                Native.setSurfaceSize(width, height);
            }

            @Override
            public void surfaceDestroyed(SurfaceHolder holder) {
                Native.setSurface(null);
            }
        });
        stage.addView(video);
        controls = createWeb(true);
        controls.setBackgroundColor(Color.TRANSPARENT);
        stage.addView(controls);
        root.addView(stage, new FrameLayout.LayoutParams(0, 0));
        setContentView(root);

        core = Core.get(this);
        core.attach(this);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private WebView createWeb(boolean own) {
        WebView web = new WebView(this);
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setTextZoom(100);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (!request.isForMainFrame() || (own ? core.owns(url) : url.equals(pageUrl))) return false;
                // As páginas ficam onde estão; o que leva para fora abre no navegador.
                if (request.hasGesture() && "https".equals(request.getUrl().getScheme())) openOutside(request.getUrl());
                return true;
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                Log.w(Core.TAG, "O navegador interno fechou; refazendo a tela");
                recreate();
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (chosen != null) chosen.onReceiveValue(null);
                chosen = callback;
                try {
                    startActivityForResult(new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("image/*"), PICK_IMAGE);
                } catch (ActivityNotFoundException none) {
                    chosen = null;
                    return false;
                }
                return true;
            }

            /** A tela cheia do player do YouTube vale para o KINO inteiro. */
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                fullPage = view;
                stage.addView(view, new FrameLayout.LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
                setFullscreen(true);
            }

            @Override
            public void onHideCustomView() {
                if (fullPage != null) stage.removeView(fullPage);
                fullPage = null;
                setFullscreen(false);
            }
        });
        return web;
    }

    private void openOutside(Uri url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE));
        } catch (ActivityNotFoundException none) {
            Toast.makeText(this, "Nenhum navegador instalado para abrir este link.", Toast.LENGTH_LONG).show();
        }
    }

    /* ---------- pedidos do motor ---------- */

    @Override
    public void onReady() {
        main.loadUrl(core.page("index.html"));
        controls.loadUrl(core.page("controls.html"));
    }

    @Override
    public void onCommand(JSONObject command) throws JSONException {
        switch (command.getString("do")) {
            case "place":
                box = command.isNull("box") ? null : command.getJSONObject("box");
                arrange();
                break;
            case "content":
                content = command.getString("value");
                if (!content.equals("page")) closePage();
                arrange();
                break;
            case "page":
                openPage(command.getString("url"));
                break;
            case "fullscreen":
                setFullscreen(command.getBoolean("on"));
                break;
            case "status":
                if (command.getBoolean("awake")) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                if (command.getBoolean("active")) askNotices();
                break;
            case "frame":
                getWindow().setStatusBarColor(Color.parseColor(command.getString("color")));
                getWindow().setNavigationBarColor(Color.parseColor(command.getString("color")));
                root.setBackgroundColor(Color.parseColor(command.getString("color")));
                break;
            case "copy":
                getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("KINO", command.getString("text")));
                break;
            case "install":
                install(new File(command.getString("file")));
                break;
            default:
                break;
        }
    }

    private void arrange() {
        if (box == null || content.equals("none")) {
            stage.setVisibility(View.GONE);
            focusLayer();
            return;
        }
        float scale = getResources().getDisplayMetrics().density;
        int left = Math.round((float) box.optDouble("x") * scale);
        int top = Math.round((float) box.optDouble("y") * scale);
        FrameLayout.LayoutParams layout = new FrameLayout.LayoutParams(
            Math.round((float) (box.optDouble("x") + box.optDouble("width")) * scale) - left,
            Math.round((float) (box.optDouble("y") + box.optDouble("height")) * scale) - top);
        layout.leftMargin = left;
        layout.topMargin = top;
        stage.setLayoutParams(layout);
        boolean mpv = content.equals("mpv");
        video.setVisibility(mpv ? View.VISIBLE : View.GONE);
        // O YouTube traz os próprios controles; na miniatura, a camada só serve para voltar ao player.
        controls.setVisibility(mpv || box.optBoolean("mini") ? View.VISIBLE : View.GONE);
        if (page != null) page.setVisibility(mpv ? View.GONE : View.VISIBLE);
        stage.setVisibility(View.VISIBLE);
        focusLayer();
    }

    /** Em tela cheia, as teclas do controle remoto vão para os controles do vídeo; fora dela, para a interface. */
    private void focusLayer() {
        WebView target = fullscreen && stage.getVisibility() == View.VISIBLE && content.equals("mpv") ? controls : main;
        if (!target.hasFocus()) target.requestFocus();
    }

    private void openPage(String url) {
        closePage();
        pageUrl = url;
        page = createWeb(false);
        page.setBackgroundColor(Color.BLACK);
        // Na TV, quem recebe as teclas é a interface, que comanda o YouTube.
        if (Core.isTv(this)) page.setFocusable(false);
        stage.addView(page, 1);
        page.loadUrl(url);
        arrange();
    }

    private void closePage() {
        if (page == null) return;
        stage.removeView(page);
        page.destroy();
        page = null;
    }

    @SuppressWarnings("deprecation")
    private void setFullscreen(boolean on) {
        if (on == fullscreen) return;
        fullscreen = on;
        root.setSystemUiVisibility(on
            ? View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            : View.SYSTEM_UI_FLAG_VISIBLE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            WindowManager.LayoutParams window = getWindow().getAttributes();
            window.layoutInDisplayCutoutMode = on
                ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT;
            getWindow().setAttributes(window);
        }
        // No celular, o filme em tela cheia fica deitado.
        if (getResources().getConfiguration().smallestScreenWidthDp < PHONE_WIDTH) {
            setRequestedOrientation(on ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        }
        focusLayer();
        core.send("fullscreen", "on", on);
    }

    /** Na primeira vez que toca ou entra em uma sala, pede para mostrar o aviso com play e pausa e os convites. */
    private void askNotices() {
        if (askedNotices || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return;
        askedNotices = true;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, ASK_NOTICES);
        }
    }

    private void install(File apk) {
        new Thread(() -> {
            try {
                InstallReceiver.install(getApplicationContext(), apk);
            } catch (IOException err) {
                Log.e(Core.TAG, "Atualização", err);
                runOnUiThread(() -> Toast.makeText(this, "Não foi possível abrir a atualização. Baixe de novo.", Toast.LENGTH_LONG).show());
            }
        }, "atualizar").start();
    }

    /* ---------- sistema ---------- */

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        if (request != PICK_IMAGE || chosen == null) return;
        Uri file = result == RESULT_OK && data != null ? data.getData() : null;
        chosen.onReceiveValue(file == null ? null : new Uri[] {file});
        chosen = null;
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (controls.hasFocus()) goBack(controls, () -> goBack(main, () -> moveTaskToBack(true)));
        else goBack(main, () -> moveTaskToBack(true));
    }

    private static void goBack(WebView web, Runnable otherwise) {
        web.evaluateJavascript("Boolean(window.kinoBack && window.kinoBack())", handled -> {
            if (!"true".equals(handled)) otherwise.run();
        });
    }

    /** O OK dos controles remotos chega como tecla própria, e avançar e voltar como teclas de mídia. */
    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int key = event.getKeyCode();
        int same = key == KeyEvent.KEYCODE_DPAD_CENTER || key == KeyEvent.KEYCODE_BUTTON_A || key == KeyEvent.KEYCODE_NUMPAD_ENTER ? KeyEvent.KEYCODE_ENTER
            : key == KeyEvent.KEYCODE_MEDIA_REWIND && fullscreen ? KeyEvent.KEYCODE_DPAD_LEFT
            : key == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD && fullscreen ? KeyEvent.KEYCODE_DPAD_RIGHT : key;
        if (same == key) return super.dispatchKeyEvent(event);
        return super.dispatchKeyEvent(new KeyEvent(event.getDownTime(), event.getEventTime(), event.getAction(), same, event.getRepeatCount(),
            event.getMetaState(), event.getDeviceId(), event.getScanCode(), event.getFlags(), event.getSource()));
    }

    @Override
    protected void onStart() {
        super.onStart();
        PlaybackService.clearInvite(this);
        core.send("focus", "on", true);
    }

    @Override
    protected void onStop() {
        core.send("focus", "on", false);
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        core.detach(this);
        if (isFinishing()) core.send("closed");
        closePage();
        root.removeAllViews();
        main.destroy();
        controls.destroy();
        super.onDestroy();
    }
}
