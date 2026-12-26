package io.github.shoowt.kino;

import android.view.Surface;

/** As funções de `kino.cpp`. */
final class Native {
    static {
        System.loadLibrary("kino");
    }

    private Native() {}

    /** Roda o Node até ele terminar; `settings` são variáveis de ambiente, no formato NOME=valor. */
    static native int runNode(String[] arguments, String[] settings);

    /** Roda um mpv até ele terminar. */
    static native int runMpv(String[] arguments);

    static native void quitMpv();

    static native void setSurface(Surface surface);

    static native void setSurfaceSize(int width, int height);
}
