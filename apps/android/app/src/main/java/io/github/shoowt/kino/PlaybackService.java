package io.github.shoowt.kino;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import org.json.JSONObject;

/** Mantém o KINO vivo enquanto toca ou está em uma sala, com play e pausa no aviso, na tela de bloqueio e no fone. */
public final class PlaybackService extends Service {
    private static final String CHANNEL = "tocando";
    private static final String INVITES = "convites";
    private static final int NOTICE = 1;
    private static final int INVITE = 2;
    private static final String TOGGLE = "io.github.shoowt.kino.TOGGLE";
    private static JSONObject status = new JSONObject();
    private static PlaybackService running;

    private MediaSession session;

    /** Liga, atualiza ou desliga conforme o que está acontecendo. */
    static void show(Context context, JSONObject next) {
        status = next;
        boolean active = next.optBoolean("active");
        if (running != null) {
            if (active) running.paint();
            else running.stopSelf();
            return;
        }
        if (!active) return;
        try {
            context.startForegroundService(new Intent(context, PlaybackService.class));
        } catch (IllegalStateException hidden) {
            // Com o KINO fora da tela, o Android não deixa começar; ele tenta de novo no próximo aviso do motor.
            Log.w(Core.TAG, "Serviço não iniciado: " + hidden.getMessage());
        }
    }

    static void invite(Context context, String text) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(INVITES, "Convites de amigos", NotificationManager.IMPORTANCE_HIGH));
        manager.notify(INVITE, new Notification.Builder(context, INVITES)
            .setSmallIcon(R.drawable.ic_notice)
            .setContentTitle("KINO")
            .setContentText(text)
            .setContentIntent(open(context))
            .setAutoCancel(true)
            .build());
    }

    static void clearInvite(Context context) {
        context.getSystemService(NotificationManager.class).cancel(INVITE);
    }

    private static PendingIntent open(Context context) {
        return PendingIntent.getActivity(context, 0, new Intent(context, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
    }

    @Override
    public void onCreate() {
        running = this;
        getSystemService(NotificationManager.class).createNotificationChannel(new NotificationChannel(CHANNEL, "Tocando agora", NotificationManager.IMPORTANCE_LOW));
        session = new MediaSession(this, "KINO");
        session.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                Core.get(PlaybackService.this).send("play");
            }

            @Override
            public void onPause() {
                Core.get(PlaybackService.this).send("pause");
            }

            @Override
            public void onSkipToNext() {
                Core.get(PlaybackService.this).send("next");
            }
        });
        session.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int id) {
        if (intent != null && TOGGLE.equals(intent.getAction())) Core.get(this).send(status.optBoolean("playing") ? "pause" : "play");
        paint();
        if (!status.optBoolean("active")) stopSelf();
        return START_NOT_STICKY;
    }

    private void paint() {
        boolean playing = status.optBoolean("playing");
        boolean video = status.optBoolean("hasVideo");
        String title = status.optString("title", "KINO");
        String text = status.optString("text", "");
        session.setMetadata(new MediaMetadata.Builder().putString(MediaMetadata.METADATA_KEY_TITLE, title).putString(MediaMetadata.METADATA_KEY_ARTIST, text).build());
        session.setPlaybackState(new PlaybackState.Builder()
            .setActions(video ? PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT : 0)
            .setState(video ? (playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED) : PlaybackState.STATE_NONE, PlaybackState.PLAYBACK_POSITION_UNKNOWN, 1)
            .build());
        Notification.Builder notice = new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notice)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open(this))
            .setOngoing(true)
            .setShowWhen(false);
        if (video) {
            PendingIntent toggle = PendingIntent.getService(this, 1, new Intent(this, PlaybackService.class).setAction(TOGGLE), PendingIntent.FLAG_IMMUTABLE);
            Icon icon = Icon.createWithResource(this, playing ? R.drawable.ic_pause : R.drawable.ic_play);
            notice.addAction(new Notification.Action.Builder(icon, playing ? "Pausar" : "Continuar", toggle).build());
            notice.setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0));
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) startForeground(NOTICE, notice.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTICE, notice.build());
    }

    @Override
    public void onDestroy() {
        running = null;
        session.release();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
