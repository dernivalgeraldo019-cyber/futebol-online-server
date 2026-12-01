# Boneco 3D para Android

Este módulo empacota o jogo 3D web correto (`oi_estadio.html`) em um APK Android usando uma WebView fullscreen, em modo paisagem.

O jogo é copiado para `app/src/main/assets/index.html` durante a preparação do projeto. O workflow `.github/workflows/android-apk.yml` compila `app-debug.apk` no GitHub Actions e disponibiliza o arquivo como artifact.

Para gerar localmente, instale Android SDK + Gradle 8.7 e rode:

```bash
gradle assembleDebug
```

O APK fica em `app/build/outputs/apk/debug/app-debug.apk`.
