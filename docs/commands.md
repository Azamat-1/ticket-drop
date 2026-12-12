# Журнал воспроизведения

Проверки выполнены на macOS arm64 12 декабря 2026 года. Ниже приведены команды из корня проекта в порядке повторения и ссылки на протоколы. Запускайте нагрузочные опыты по одному. Полные логи с временными путями и параметрами окружения в репозиторий не входят.

## Среда и приложение

Для Mac с Homebrew используются `docker`, `docker-compose`, `docker-buildx` и `colima`. Для повторения тестов на хосте дополнительно нужны Go, Node.js с npm, k6, Trivy, Gitleaks, Python 3, jq и curl. Проверенный набор для Kubernetes приведён [отдельно](infra.md).

```bash
colima start --cpu 3 --memory 4 --disk 24
docker version
docker compose version
go version
k6 version
docker-compose up -d
docker compose ps -a
curl -fsS http://127.0.0.1:8080/ready
./scripts/smoke.sh
```

Первая команда нужна только для Colima. При первом запуске дождитесь готовности контейнеров. [Состав среды](../evidence/load/environment.txt) · [Проверка повторного запуска](../evidence/checks/compose.txt) · [Протокол HTTP](../evidence/load/smoke.txt)

## Качество кода и сборка

```bash
./scripts/check.sh
./scripts/integration.sh
(cd web && npm ci && npm audit --audit-level=high && npm run build)
docker compose build
docker images --filter 'reference=ticketdrop-*:dev'
trivy image --scanners vuln ticketdrop-api:dev
trivy image --scanners vuln ticketdrop-gateway:dev
gitleaks git . --log-opts=--all --redact
gitleaks dir . --redact
./scripts/release-check.sh
```

При запуске проверки версии используйте чистую копию исходников. [Анализ и тесты](../evidence/checks/) · [Сохранение и загрузка версии](../evidence/checks/images.txt) · [Инструкция по выпуску](release.md)

## Устойчивость, мониторинг и нагрузка

```bash
./scripts/incident.sh
./scripts/drill.sh ticketdrop-api:dev
./scripts/outage.sh
./scripts/restore-test.sh
python3 load/run.py
curl -fsS 'http://127.0.0.1:9090/api/v1/query?query=up' | jq '.data.result'
./infra/demo.sh
```

Первые четыре опыта описаны в [протоколах отказов](../evidence/drills/). Сценарий k6 проверяет только выделенный зал и читает каталог, при повторении пишет результаты в `tmp/load`. [Сводка замеров](load.md) · [Управление данными и Git](engineering.md) · [События HPA](../evidence/infra/kind.txt)

Штатная остановка основного стенда — `docker compose down`. Если Colima запущена исключительно для этого проекта, после завершения демонстрации можно выполнить `colima stop`.
