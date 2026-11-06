# App Android (APK)

O APK é o próprio PWA publicado na Vercel, empacotado como **Trusted Web Activity (TWA)**
com o [Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap) do Google. Ele abre
`https://coillect.vercel.app` em tela cheia, sem a barra do navegador, e se atualiza junto
com o site: só é preciso gerar um APK novo para mudar nome, ícone, cores ou versão.

| Item | Valor |
|---|---|
| Pacote | `app.vercel.coillect` |
| Versão | 1.0.0 (código 1) |
| Android mínimo | 7.0 (API 24), exigido pela biblioteca `androidbrowserhelper` |
| Navegador | Usa o Chrome do aparelho; sem Chrome, abre numa aba personalizada |

## Instalar no celular

1. Copie `app-release-signed.apk` para o celular (cabo USB, Google Drive, WhatsApp…).
2. Abra o arquivo e permita **instalar apps desta fonte** quando o Android pedir.
3. O ícone **cOillect** aparece na gaveta de apps.

Com o celular ligado por USB e a depuração ativada: `adb install -r app-release-signed.apk`.

## Barra do navegador e `assetlinks.json`

O Android só abre o app sem a barra de endereço se o site declarar o certificado do APK em
[`app/public/.well-known/assetlinks.json`](../app/public/.well-known/assetlinks.json)
(publicado em `https://coillect.vercel.app/.well-known/assetlinks.json`). Se a chave de
assinatura mudar, a impressão digital SHA-256 desse arquivo precisa mudar junto.

## Gerar uma versão nova

O projeto Android fica **fora do repositório**, em `~/Projects/FATEC/cOillect/coillect-android`,
junto com a chave de assinatura (`assinatura/`). A chave **não pode ser perdida**: um APK
assinado com outra chave não instala por cima do anterior.

Ambiente (sem sudo): Java 17 pelo `mise` (`java@temurin-17.0.21+9`), Android SDK em
`~/.local/share/android-sdk` (build-tools 36.1.0, platform android-36) e Bubblewrap em
`~/.local/share/bubblewrap`, configurado em `~/.bubblewrap/config.json`.

```bash
cd ~/Projects/FATEC/cOillect/coillect-android
# 1. ajuste versão/nome em gerar-manifesto.cjs (appVersionCode sempre maior que o anterior)
node gerar-manifesto.cjs
BW=~/.local/share/bubblewrap/node_modules/.bin/bubblewrap
$BW update --skipVersionUpgrade
# 2. senha em assinatura/SENHA.txt
BUBBLEWRAP_KEYSTORE_PASSWORD=... BUBBLEWRAP_KEY_PASSWORD=... $BW build --skipPwaValidation
```

Saída: `app-release-signed.apk` (instalação direta) e `app-release-bundle.aab` (Google Play).
