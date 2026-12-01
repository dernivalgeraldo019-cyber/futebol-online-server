# Boneco 3D para Android

Este módulo executa o jogo 3D web correto (`oi_estadio.html`) em um APK Android usando uma WebView fullscreen, em modo paisagem; o HTML é baixado após a instalação e não é empacotado no APK.

Ao abrir, o APK baixa a versão atual de `public/index.html` com cache desativado e salva o arquivo na pasta privada do próprio aplicativo. Assim, mudanças de menu, personagens, textos e código chegam automaticamente sem reinstalar o aplicativo. O HTML não é mais empacotado nos assets do APK. Se não houver internet, ele usa o último HTML baixado no armazenamento privado; na primeira abertura, é necessário ter internet.

O workflow `.github/workflows/android-apk.yml` compila `app-debug.apk` no GitHub Actions e disponibiliza o arquivo como artifact. O conteúdo remoto é obtido por uma origem pública que entrega o arquivo como `text/html`:

`https://raw.githack.com/dernivalgeraldo019-cyber/futebol-online-server/main/public/index.html`

O build `release` ativa R8/ProGuard e remoção de recursos para dificultar engenharia reversa do código nativo. HTML nunca deve conter senhas ou chaves secretas: qualquer conteúdo executado no aparelho pode ser inspecionado. Regras importantes, contas e progresso ficam no servidor; o APK usa a versão remota e mantém apenas o último download no armazenamento privado como fallback.

Para gerar localmente, instale Android SDK + Gradle 8.7 e rode:

```bash
gradle assembleDebug
```

O APK fica em `app/build/outputs/apk/debug/app-debug.apk`.
