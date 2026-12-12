# Как получить проверенную версию

Для локального старта достаточно [сборки из исходников](../README.md#запуск). Если нужна точная версия, перейдите на [страницу выпусков](https://github.com/Azamat-1/ticket-drop/releases) и выберите тег. Для сборки из чистой копии репозитория выполните следующие команды.

```bash
git switch --detach v1.3.0
./scripts/release-check.sh v1.3.0
```

[Сценарий](../scripts/release-check.sh) берёт из Git только файлы выбранного коммита и собирает обе цели Dockerfile с тегом версии и SHA из Git, сохраняет их с временными тегами, снимает эти теги и загружает архивы. Проверяются исходные ID. Затем поднимается отдельный Compose на портах 18380, 18300, 18390, 18393, 18310. Сверяются `/health` и 96 мест. Скрипт удаляет свой временный стенд, сохраняя локальные образы. Для обычной ветки запускайте скрипт без аргумента, чтобы получить тег по SHA.

## Готовые образы

В чистой копии исходников на теге `v1.3.0` скачайте из одного выпуска файл `SHA256SUMS` и архив для нужной платформы в текущий каталог. Команды ниже рассчитаны на Linux amd64. На Apple Silicon выберите `linux-arm64`. На Mac команда `shasum -a 256 -c` доступна в системе, на Linux также можно использовать `sha256sum -c`.

```bash
(
set -eo pipefail
archive=images-v1.3.0-linux-amd64.tar.gz
grep -F "  $archive" SHA256SUMS | shasum -a 256 -c -
docker load -i "$archive"
export APP_IMAGE=ticketdrop-api:v1.3.0
export GATEWAY_IMAGE=ticketdrop-gateway:v1.3.0
revision=$(git rev-parse HEAD)
test "$revision" = "$(git rev-parse 'v1.3.0^{commit}')"
docker compose up -d --no-build --wait --wait-timeout 180
for service in api standby candidate gateway; do
  cid=$(docker compose ps -q "$service")
  role=ticketdrop-api
  if [[ "$service" == gateway ]]; then role=ticketdrop-gateway; fi
  test "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.title"}}' "$cid")" = "$role"
  test "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$cid")" = "$revision"
  test "$(docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$cid")" = v1.3.0
done
curl -fsS http://127.0.0.1:8080/health | jq -e --arg rev "$revision" '.version=="v1.3.0" and .revision==$rev'
./scripts/observability.sh
./scripts/smoke.sh
)
```

Архив содержит два образа проекта. Образы PostgreSQL, Prometheus, Alertmanager, Grafana и Loki при первом запуске загружаются по закреплённым digest. В архиве `ticketdrop-v1.3.0-linux-amd64.tar.gz` находятся два отдельных исполняемых файла. Для витрины нужна статика в `/www`, которая входит в образ шлюза.

## Что делает CI

1. [Конвейер](../.github/workflows/ci.yml) проверяет формат тега, запускает статический анализ и интеграционные тесты. Ошибка любой проверки блокирует задачу `publish`. В `verify` для репозитория разрешено только чтение.
2. Временный Compose проверяется реальными HTTP-запросами, Chrome и сценариями отказа. Отдельный сценарий [восстанавливает тестовую продажу](recovery.md) в новую базу. Отчёты прилагаются даже при сбое.
3. Для тега запускается отдельная задача с разрешением `packages: write`. Временный `GITHUB_TOKEN` выдаёт GitHub. Собственных ключей для выпуска нет. Buildx собирает два индекса для Linux amd64 и arm64. В GHCR они получают имена `ghcr.io/azamat-1/ticket-drop-api` и `ghcr.io/azamat-1/ticket-drop-gateway` и тег `sha-<12 символов>`.
4. Задача загружает образы по digest, сравнивает OCI-метки с Git SHA и развёртывает их вместе на amd64. Проверяет бронирование и ответ `/health`. Только после этого создаются теги версии. Операции с двумя тегами последовательные. При частичном сбое нужно проверить оба digest в журнале перед развёртыванием.

Для загрузки из реестра можно выполнить `docker pull ghcr.io/azamat-1/ticket-drop-api:v1.3.0` и аналогичную команду для `ticket-drop-gateway`. Экспортируйте переменные `APP_IMAGE` и `GATEWAY_IMAGE` с полными именами из реестра. Доступ к выпускам репозитория и доступ к пакетам GHCR проверяются отдельно.

## Как проверить происхождение

В блоке запуска выше проверяются контрольная сумма архива, соответствие Git SHA версионному тегу, метки всех трёх контейнеров API и шлюза и данные `/health`. Для следующих вызовов Compose укажите те же `APP_IMAGE` и `GATEWAY_IMAGE`. [Репетиция отката одной реплики](rollback.md) и смена всей афиши имеют разные границы.

GitHub Actions экспортирует архив amd64. Вложения GitHub Release публикуются отдельно после проверки обоих вариантов. Архив arm64 проходит локальную проверку на Apple Silicon. Версионные теги не переиспользуются.
