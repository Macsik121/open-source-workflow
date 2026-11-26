# Паспорт проекта (`PROJECT_PROFILE.md`) — Шаблон Слоя 2 (v2.0)

> Заполняется за ~15 минут по алгоритму из `OSS_PLAYBOOK.md` (шаг 4) при подключении **любого** нового open-source репозитория. Передаётся в чат вместе с неизменным ядром `CORE_SYSTEM_PROMPT.md`.

---

## 1. Базовые реквизиты
- **Репозиторий:** `https://github.com/<ORG>/<REPO>`
- **Личный форк:** `https://github.com/<USER>/<REPO>` *(чистый форк, НЕ синхронизируется с `oss-workbench`!)*
- **Целевая ветка (default):** `<main / 7.x>`
- **Другие активные ветки (для проверки прецедентов):** `<например: 6.x, next, release/*>`
- **Трек портфолио:** `Data / БД / Инфра` | `Full-Stack + Системный анализ / Документация`
- **Лицензия:** `<Apache-2.0 / MIT / ...>`
- **Команда быстрой гидрации `/tmp` (0 лимитов GitHub API):**
  ```bash
  git clone --depth 50 --filter=blob:none --branch <BRANCH> https://github.com/<ORG>/<REPO>.git /tmp/<slug>
  ```

## 2. Юридика, безопасность и шаблоны GitHub
- **CLA / ICLA / DCO (`Signed-off-by`):** `<требуется / нет / ссылка на форму>`
- **Канал Security Disclosure (`SECURITY.md`):** `<Private Vulnerability Reporting / security@... — публичные Issues по уязвимостям ЗАПРЕЩЕНЫ>`
- **Шаблоны Issues (`.github/ISSUE_TEMPLATE/`):** `<какие формы есть; доступен ли Open a blank issue>`
- **Шаблон PR (`.github/pull_request_template.md`):** `<обязательные секции / чеклист>`

## 3. Реальность CI, ревью и `CODEOWNERS`
- **Есть ли `paths-ignore` для `.md` в `.github/workflows/`:** `<Да / Нет — цена docs-PR>`
- **Требования к мёржу:** `<сколько аппрувов, обязательные проверки, ручной запуск CI для форков>`
- **Ключевые владельцы (`.github/CODEOWNERS`):** `<путь -> @team>`
- **Граница документации:** `<всё в этом репо / user-docs в отдельном репо>`

## 4. Карта комьюнити, культура ревью и `Active Maintainers Map`
- **Официальные каналы комьюнити:** `<GitHub Discussions / Telegram / Discord / Slack / Mailing List / сайт>`
- **Срез закрытых PR (последние 30–100, из `00_DR_MASTER_MAP.md`):**
  - Смёржено всего: `<X / Y>`, внешние авторы: `<A смёржено / B закрыто без мёржа>`
  - Формат заголовков PR и коммитов: `<Conventional Commits / [TICKET-123] / imperative>`
  - Типовые причины отказов / задержек: `<например: нет тестов, большой дифф, без Issue, AI-slop>`
- **Активные мейнтейнеры по областям (`Active Maintainers Map`, из `00_DR_MASTER_MAP.md`):**
  - `<директория 1>` → `<авторы по git log -n 50>` *(никогда не тегать без причины)*
  - `<директория 2>` → `<авторы по git log -n 50>`
- **Предупреждения по тональности и этикету:** `<например: Issue #NNN — болезненная тема / строгая зона CI>`
- **Текущий статус `Trust Ladder` и `No Pile-Up`:**
  - Уровень `Trust Ladder`: `0 (Наблюдение)` | `1 (Нулевая цена CI)` | `2 (1–2 PR)` | `3 (Инженерный радар)`
  - Открыто наружу прямо сейчас: `Issues: 0/1`, `PRs: 0/1`

## 5. Локальный стенд (`D1`) и `DR Code Pack`
- **Что проверяется локально на 1 машине (`V3`):** `<Docker Compose / npm test / pytest / local DB>`
- **Что недоступно локально (`V4` — только доказательный Issue):** `<multi-host / cloud-only / GPU>`
- **Команда сборки `DR Code Pack` (с исключением тяжёлого ядра и `OOS` upstream/vendor каталогов):**
  ```bash
  npx --yes tsx scripts/pack-for-dr.ts --repo /tmp/<slug> --slug <slug> --github <ORG>/<REPO> --mode layered --exclude-dirs <heavy_core,oos_vendor> --max-mb 1.5
  ```

## 6. Снимок активных конфликтов (`T0` на дату: `YYYY-MM-DD`)
- **Горячие модули (высокий churn по `git log -n 50`):** `<каталоги -> только ISSUE-FIRST>`
- **Файлы, занятые открытыми PR (`OOS`):** `<PR #NNN -> файл -> причина паузы>`
- **Топ-3 направления для Инженерного радара (Уровень 3 `Trust Ladder`):** `<сложные подсистемы без диаграмм / открытые RFC / DevEx-пробелы>`

## 7. Журнал `Post-Interaction Debrief` (обновляется после каждого ответа мейнтейнера)
- *(Записей пока нет — заполнять по шаблону из `COMMUNITY_PLAYBOOK.md` после первого живого ответа в Issue/PR.)*
