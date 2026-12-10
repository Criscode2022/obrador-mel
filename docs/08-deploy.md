---
title: Puesta en marcha y despliegue
---

# Puesta en marcha y despliegue

## Requisitos

| Herramienta      | Para                                                       | Obligatorio |
| ---------------- | ---------------------------------------------------------- | ----------- |
| Node 24          | El motor y la web                                          | Sí          |
| Docker           | Postgres y Qdrant                                          | Sí          |
| Bionic (LM Studio) | El modelo y los embeddings                               | No: sin él, la búsqueda va por palabras |

## Arrancar

```bash
git clone https://github.com/Criscode2022/obrador-mel.git
cd obrador-mel

./scripts/up.sh                # Postgres, Qdrant, dependencias del motor y tablas
npm --prefix engine start      # el motor, en :8790
```

En otra terminal:

```bash
npm --prefix web ci
npm --prefix web start         # la web, en http://127.0.0.1:4210
```

Con eso ya funciona todo menos las respuestas del modelo. Para tenerlas:

```bash
# Bionic (LM Studio) con qwen4-35b-a3b-gsq-rco y nomic-embed-text v1.5, en 127.0.0.1:1235.
# Sirve cualquier servidor compatible con OpenAI: cambia LLM_BASE_URL y los modelos en .env.
./scripts/ingest.sh            # embebe el conocimiento; solo hace falta una vez
```

La ingesta también se hace sola en la primera pregunta que la necesita, pero esa primera pregunta tarda más.

## Comprobar que funciona

```bash
curl -s http://127.0.0.1:8790/health
# {"ok":true,"db":true,"service":"obrador-mel-engine"}

./scripts/eval.sh              # 32 conversaciones de extremo a extremo
```

## Variables

Todas tienen un valor por defecto y están en `.env.example`. `scripts/up.sh` crea `.env` a partir de él si no existe. Las variables del entorno del proceso ganan a las de `.env`.

| Variable             | Por defecto                | Para                                            |
| -------------------- | -------------------------- | ----------------------------------------------- |
| `POSTGRES_HOST`      | `127.0.0.1`                | Servidor de Postgres                            |
| `POSTGRES_PORT`      | `55432`                    | Puerto de Postgres                              |
| `POSTGRES_USER`      | `obrador`                  | Usuario                                         |
| `POSTGRES_PASSWORD`  | `obrador`                  | Contraseña. Cámbiala fuera de tu máquina        |
| `POSTGRES_DB`        | `obrador`                  | Base de datos                                   |
| `QDRANT_PORT`        | `56333`                    | Puerto que publica Docker                       |
| `QDRANT_URL`         | `http://127.0.0.1:56333`   | Dónde busca el motor                            |
| `LLM_BASE_URL`       | `http://127.0.0.1:1235/v1` | API compatible con OpenAI (Bionic)              |
| `LLM_CHAT_MODEL`     | `qwen4-35b-a3b-gsq-rco`    | Modelo de las respuestas                        |
| `LLM_EMBED_MODEL`    | `text-embedding-nomic-embed-text-v1.5` | Modelo de los embeddings            |
| `LLM_API_KEY`        | `lm-studio`                | Token; Bionic acepta cualquiera                 |
| `ENGINE_PORT`        | `8790`                     | Puerto del motor                                |
| `ENGINE_HOST`        | `127.0.0.1`                | Dirección en la que escucha el motor            |
| `OUTPUT_DIR`         | `output/`                  | Carpeta del markdown de cierre                  |
| `WEB_PORT`           | `4310`                     | Puerto de `serve.mjs`                           |
| `WEB_DIST`           | `web/dist/…/browser`       | Carpeta de estáticos de `serve.mjs`             |
| `TRUST_PROXY`        | `0`                        | `1` si hay un proxy de confianza delante        |

## Producción

La [demo pública](https://mesa.cristiancode.dev/demo/pasteleria) corre en un Mac mini, porque el modelo necesita una máquina propia. Lo que sigue es cómo se pondría en marcha este repositorio en una máquina así.

```bash
./scripts/up.sh
npm --prefix web ci && npm --prefix web run build

npm --prefix engine start      # el motor, solo en 127.0.0.1
npm --prefix web run serve     # la web y la API cerrada, en 127.0.0.1:4310
```

Falta lo que publique `127.0.0.1:4310` a Internet con HTTPS: un proxy inverso o un túnel. `serve.mjs` no habla HTTPS ni escucha fuera de esa dirección a propósito.

Antes de abrirlo:

- Pon `TRUST_PROXY=1`. Sin eso, todo el tráfico que llega por el proxy cuenta como una sola dirección y el límite de 40 mensajes por minuto salta enseguida. Sin proxy, déjalo en `0`, porque un cliente podría inventarse la cabecera `X-Forwarded-For`.
- Cambia `POSTGRES_PASSWORD`.
- Ten en cuenta que los mensajes de los visitantes se guardan. Tarjetas y DNI se tapan antes, pero el resto no se purga.
- Si el proxy corta las peticiones largas, deja margen: una respuesta con Bionic ocupado tarda varios segundos.

## Memoria

El motor usa el modelo que Bionic ya tiene cargado para todas las apps del Mac (Qwen4 35B A3B), así que no carga otro. El de los embeddings (unos 300 MB) lo carga Bionic en su primer uso. Qwen4 piensa antes de contestar y Bionic no deja apagarlo, así que el motor empieza cada respuesta con el pensamiento ya cerrado (`<think></think>`): quien encarga una tarta no espera a que piense. Bionic comparte 64k de contexto entre todas las peticiones; si está lleno u ocupado, el motor lo intenta una vez más y, si vuelve a fallar, usa el plan B.

Cuando alguien abre el chat, la web pide cargar el modelo de los embeddings (`POST /api/warm`) para que la primera pregunta no espere a que Bionic lo cargue.

## Parar y limpiar

```bash
docker compose down            # para Postgres y Qdrant, conserva los datos
docker compose down -v         # además borra los datos
```

Ver [Operación](./29-operations.md) para los problemas más comunes.
