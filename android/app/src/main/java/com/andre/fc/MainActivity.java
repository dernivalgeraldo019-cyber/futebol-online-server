package com.andre.fc;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    private static final String REMOTE_GAME_URL =
        "https://raw.githubusercontent.com/dernivalgeraldo019-cyber/futebol-online-server/main/public/index.html";
    private static final String REMOTE_GAME_BASE =
        "https://raw.githubusercontent.com/dernivalgeraldo019-cyber/futebol-online-server/main/public/";
    private static final int MAX_HTML_BYTES = 8 * 1024 * 1024;

    private WebView webView;
    private File cachedHtml;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        hideSystemUi();

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF12102B);
        webView.setWebViewClient(new WebViewClient());
        webView.setWebChromeClient(new WebChromeClient());

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        settings.setLoadWithOverviewMode(false);
        settings.setUseWideViewPort(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);

        setContentView(webView);
        cachedHtml = new File(new File(getFilesDir(), "boneco3d"), "index.html");
        updateGameFromRemote();
    }

    private void updateGameFromRemote() {
        new Thread(() -> {
            boolean downloaded = downloadHtml();
            runOnUiThread(() -> {
                if (cachedHtml.exists()) {
                    loadCachedHtml();
                } else if (!downloaded) {
                    webView.loadDataWithBaseURL(
                        REMOTE_GAME_BASE,
                        "<h1>Não foi possível baixar o jogo.</h1><p>Conecte-se à internet e tente novamente.</p>",
                        "text/html",
                        "UTF-8",
                        null
                    );
                }
            });
        }).start();
    }

    private boolean downloadHtml() {
        HttpURLConnection connection = null;
        File directory = cachedHtml.getParentFile();
        File temporary = new File(directory, "index.html.tmp");
        try {
            if (directory != null && !directory.exists() && !directory.mkdirs()) return false;
            URL url = new URL(REMOTE_GAME_URL + "?v=" + System.currentTimeMillis());
            connection = (HttpURLConnection) url.openConnection();
            connection.setInstanceFollowRedirects(true);
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("Cache-Control", "no-cache");
            connection.setRequestProperty("User-Agent", "Boneco3D-Android/1.0.1");
            if (connection.getResponseCode() < 200 || connection.getResponseCode() >= 300) return false;

            try (InputStream input = connection.getInputStream(); FileOutputStream output = new FileOutputStream(temporary)) {
                byte[] buffer = new byte[8192];
                int read;
                int total = 0;
                while ((read = input.read(buffer)) != -1) {
                    total += read;
                    if (total > MAX_HTML_BYTES) throw new IOException("HTML remoto muito grande");
                    output.write(buffer, 0, read);
                }
            }
            if (temporary.length() < 1000) throw new IOException("HTML remoto inválido");
            if (cachedHtml.exists() && !cachedHtml.delete()) throw new IOException("não foi possível substituir o cache");
            if (!temporary.renameTo(cachedHtml)) throw new IOException("não foi possível salvar o cache");
            return true;
        } catch (Exception ignored) {
            if (temporary.exists()) temporary.delete();
            return false;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void loadCachedHtml() {
        try (FileInputStream input = new FileInputStream(cachedHtml); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int read;
            while ((read = input.read(buffer)) != -1) output.write(buffer, 0, read);
            String html = output.toString(StandardCharsets.UTF_8.name());
            // O HTML baixado fica no armazenamento privado do app, mas é interpretado como página HTML.
            webView.loadDataWithBaseURL(REMOTE_GAME_BASE, html, "text/html", "UTF-8", null);
        } catch (Exception error) {
            webView.loadDataWithBaseURL(REMOTE_GAME_BASE, "<h1>Erro ao abrir o jogo.</h1>", "text/html", "UTF-8", null);
        }
    }

    private void hideSystemUi() {
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                | View.SYSTEM_UI_FLAG_FULLSCREEN
                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        );
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUi();
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }
}
