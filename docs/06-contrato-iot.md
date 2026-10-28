# Contrato de comunicação do sensor

Especificação para o firmware do ESP32 enviar leituras à nuvem.

## Requisição

```
POST https://sshzfagqjzydgesrmiyf.supabase.co/rest/v1/rpc/registrar_leitura
Content-Type: application/json
apikey: <SUPABASE_PUBLISHABLE_KEY>

{"chave": "<CHAVE_DO_DISPOSITIVO>", "distancia_cm": 23.4}
```

| Campo | Tipo | Descrição |
|---|---|---|
| `apikey` (cabeçalho) | texto | Chave pública do projeto (`sb_publishable_…`). Pode ficar no firmware. |
| `chave` | texto (48 hex) | Chave secreta do dispositivo, gerada pela empresa no app. Uma por sensor. |
| `distancia_cm` | número | Distância do sensor até a superfície do óleo, em centímetros, com 1 casa decimal. |

O firmware envia **apenas a distância**. O cálculo do nível usa a calibração do galão
cadastrada na nuvem (distância com galão vazio e distância com galão cheio), então
trocar de galão ou recalibrar não exige regravar o ESP32.

## Respostas

| HTTP | Corpo | Significado | Ação do firmware |
|---|---|---|---|
| 200 | `{"ok":true,"vinculado":true,"galao":"G-001","nivel_pct":71.4,"litros":35.7}` | Leitura registrada | Seguir normalmente |
| 200 | `{"ok":true,"vinculado":false}` | Sensor sem galão associado | Seguir; a empresa precisa associar |
| 403 | `{"code":"28000","message":"Chave de dispositivo inválida."}` | Chave errada ou revogada | Parar de enviar e sinalizar erro (LED) |
| 404 | `{"code":"PGRST202",...}` | Campo ausente ou nome errado | Corrigir o firmware |
| outros / sem rede | — | Falha temporária | Tentar de novo no próximo ciclo |

## Recomendações para o firmware

- **Filtrar ruído:** fazer de 5 a 7 medições seguidas e enviar a **mediana**,
  descartando leituras sem eco (`None`). Uma leitura falsa acima de 90% dispararia uma
  coleta automática.
- **Intervalo:** 60 s em uso normal; 5–10 s no modo de demonstração.
- **Conexão:** reconectar ao Wi-Fi se cair; timeout de 10 s na requisição.
- **Sinalização:** LED indicando enviando / erro de rede / chave inválida.
- **Configuração** em `config.py`, fora do Git: SSID, senha do Wi-Fi, URL, `apikey` e
  chave do dispositivo.

## Exemplo (MicroPython)

```python
import urequests, ujson

URL = "https://sshzfagqjzydgesrmiyf.supabase.co/rest/v1/rpc/registrar_leitura"

def enviar(distancia_cm):
    r = urequests.post(
        URL,
        headers={"Content-Type": "application/json", "apikey": config.PUBLISHABLE_KEY},
        data=ujson.dumps({"chave": config.CHAVE_DISPOSITIVO, "distancia_cm": round(distancia_cm, 1)}),
    )
    try:
        return r.status_code, r.json()
    finally:
        r.close()
```

## Calibração

1. Com o galão **vazio** e o sensor na tampa, anotar a distância medida → `distancia_vazio_cm`.
2. Medir a distância na altura considerada **cheio** (abaixo da boca) → `distancia_cheio_cm`.
3. Cadastrar os dois valores no galão pelo app da empresa.

Nível = (vazio − medida) ÷ (vazio − cheio) × 100, limitado a 0–100%.
Exemplo com vazio = 40 cm e cheio = 5 cm: medida de 15 cm → 71,4%.
