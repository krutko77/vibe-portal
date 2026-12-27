# Деплой vibe-portal с нуля на новом сервере

Пошаговый раннбук для установки vibe-portal на чистый сервер (новый физический
хост/VM). Это **отдельный документ от `new-server-setup.md`** — тот описывает
проксмокс/железо/VM-раскладку смартейповского сервера, этот — конкретно
установку приложения vibe-portal, независимо от того, где именно оно крутится
(bare metal, VM, отдельная VM `vm-portals` из плана `new-server-setup.md` — не
важно). Архитектурные детали и назначение каждого куска — в `CLAUDE.md`, здесь —
только последовательность действий.

Не описано и не нужно для этого рантайма: dev-portal (сосед на том же сервере
в проде) — vibe-portal от него не зависит, ставится отдельно.

## 0. Что нужно иметь заранее

- Доменное имя, указывающее на сервер (в проде — `vibe.kiselevgroup.com`).
- OAuth-креды Claude (`.credentials.json` от `claude login` — см. шаг 6).
  Без них шим не сможет проксировать запросы учеников.
- Доступ к внешнему HTTPS-прокси для исходящих запросов к `api.anthropic.com`
  (см. `CLAUDE.md` → Anthropic-shim, п.4) — используется тот же прокси, что и
  у dev-портала, либо любой другой рабочий HTTP(S)-прокси. Взять креды неоткуда
  автоматически — это внешняя зависимость, добыть отдельно.

## 1. Требования к серверу

- Linux (Debian/Ubuntu; ниже команды — под `apt`).
- Docker Engine (`docker`, `docker network`, `docker.service` в systemd).
- Node.js 22.x на хосте (панель и шим — обычные node-процессы, не в контейнере).
- nginx + certbot (Let's Encrypt).
- Пакеты для панели: `apache2-utils` (даёт `htpasswd`), `zip`, `openssh-client`
  (даёт `ssh-keygen` — панель генерит per-student ed25519-ключи для десктопного
  VS Code).
- `iptables` (legacy или nf_tables-совместимый — скрипт изоляции зовёт `iptables`
  напрямую).
- `code-server` **на хосте** (не только внутри образа ученика!) — отдельный
  экземпляр нужен `vibe-admin-code.service` (браузерный VS Code admin'а на
  `/admin-code/`, слушает `127.0.0.1:8300`, root — `/opt/vibe-portal`). Ставится
  не из `apt`, а официальным скриптом (тем же, что бейкается в
  `workspace-image/Dockerfile`).
- `claude` CLI **на хосте** (`npm install -g @anthropic-ai/claude-code` →
  `/usr/bin/claude`). Нужен для двух вещей: `claude login` в шаге 6.1 (откуда
  берётся `.credentials.json` для шима) и панельных чатов project-chat /
  user-chat — они спавнят `claude` на хосте мимо шима (`CLAUDE_BIN` в
  `panel/lib/project-chat.js`, по умолчанию `/usr/bin/claude`). Без него
  панель стартует, но чаты в панели падают при первом сообщении.

```bash
apt-get update
apt-get install -y docker.io nginx certbot python3-certbot-nginx \
    apache2-utils zip openssh-client iptables

curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs

curl -fsSL https://code-server.dev/install.sh | sh
npm install -g @anthropic-ai/claude-code

systemctl enable --now docker
```

Версии на текущем сервере (2026-11-09), для ориентира: Node `v22.23.0`,
code-server `1.129.0`, claude-code `2.1.316`. Пакеты для опционального
`deploy-service` (§12) — `pm2`, `rsync`, `php-fpm` — перечислены там.

**Фаервол / security group облачного провайдера.** Кроме очевидных 80/443
(nginx), контейнеры учеников публикуют desktop-SSH наружу на диапазоне
**8400-8499/tcp** (`CLAUDE.md` → «Десктопный VS Code по SSH», по одному порту
на ученика, `panel/lib/students.js → allocateSshPort()`). На хосте это
принимает сам Docker (port publish), локальный `iptables`/`ufw` тут ни при
чём — но облачный firewall/security group перед сервером этот диапазон по
умолчанию обычно дропает. Если он нужен — открыть заранее; если нет — десктопный
VS Code по SSH у учеников просто не будет работать (code-server в браузере
при этом не пострадает, он не выходит за nginx).

## 2. Клонировать репозиторий

```bash
git clone <адрес-репозитория> /opt/vibe-portal
cd /opt/vibe-portal
npm --prefix panel install
npm --prefix shim install
```

## 3. Внешняя структура данных (`/data/`)

Всё, что не должно ехать в git (workspace'ы учеников, секреты, сессии,
транскрипты) — вне `/opt/vibe-portal/`, в `/data/`:

```bash
mkdir -p /data/vibe-students
mkdir -p /data/config/{auth,env,sessions-vibe,transcripts,ssh,vscode-server}
chmod 700 /data/config/auth /data/config/env
```

Ничего внутри `/data/config/auth/*` и `/data/config/env/*` не коммитится в git
(секреты и учётки) — см. `CLAUDE.md` п.2 «Секреты никогда в git».

## 4. Docker-образ ученика (`vibe-workspace:dev`)

```bash
cd /opt/vibe-portal/workspace-image
docker build -t vibe-workspace:dev .
```

Образ = Debian 12 + Node 22 + code-server + `@anthropic-ai/claude-code` +
`openssh-server` + `php-cli` + системные библиотеки для headless-браузеров
(`npx playwright install-deps chromium` — нужны скиллам вроде
webapp-testing/superpowers, которые сами ставят Playwright/Puppeteer внутри
проекта ученика, без sudo доустановить `.so`-шки иначе было бы нечем) —
см. `Dockerfile`, комментарии там же объясняют, почему `HOME` не бейкается,
а передаётся явно при `docker create`.

Пересобирать после `git pull`, если менялся `workspace-image/Dockerfile`.

## 5. Docker-сеть `vibe-net`

```bash
docker network create vibe-net --subnet 172.30.0.0/24
```

Важно: **имя bridge-интерфейса, который создаст docker для этой сети, заранее
неизвестно** (`br-<первые 12 hex network ID>`, генерится в момент создания сети,
не персистентно между хостами/ребутами). `scripts/setup-iptables.sh` вычисляет
его сам через `docker network inspect vibe-net` при каждом запуске — ничего
хардкодить не нужно, но сеть **обязательно должна существовать до первого
запуска `vibe-iptables.service`** (иначе `docker network inspect` в скрипте
упадёт).

## 6. Секреты

### 6.1 OAuth-креды Claude

```bash
mkdir -p /root/.claude
cp /path/to/your/claude-credentials.json /root/.claude/.credentials.json
chmod 600 /root/.claude/.credentials.json
```

Это тот же файл, которым пользуется хостовый `claude` CLI (единый источник —
см. `CLAUDE.md` → Anthropic-shim, «Единый OAuth-файл»). Проще всего получить
его — выполнить `claude login` на этом же сервере и он появится тут сам.

### 6.2 Прокси для внешних запросов к Anthropic

`/data/config/env/proxy.env`:
```
HTTPS_PROXY=http://user:pass@host:port
NO_PROXY=github.com,*.github.com,githubusercontent.com,*.githubusercontent.com,npmjs.org,*.npmjs.org,pypi.org,*.pypi.org,files.pythonhosted.org,open-vsx.org,*.open-vsx.org,marketplace.visualstudio.com,*.marketplace.visualstudio.com,localhost,127.0.0.1,172.30.0.0/24,::1,openvsx.eclipsecontent.org,*.eclipsecontent.org
```

`NO_PROXY` выше — дословно как на текущем сервере (секретов в нём нет). Он
нужен не шиму (шим всегда ходит через явный `ProxyAgent` и `NO_PROXY` не
читает), а остальным потребителям этого же файла: `vibe-admin-code`,
`keepalive-claude` и `vibe-panel`. Хосты из списка идут напрямую, потому что
прокси их либо не пускает, либо в этом нет смысла. Особенно важны
`openvsx.eclipsecontent.org,*.eclipsecontent.org` (добавлены 2026-10-05):
Open VSX отдаёт VSIX редиректом на этот CDN, прокси на нём отвечает
`CONNECT 403`, а admin code-server показывает при установке или обновлении
расширения невнятное `Error while installing extension: [object Object]`.
Правка `proxy.env` начинает действовать только после рестарта зависимых
сервисов.

**Смена пароля прокси (инцидент 2026-11-27/28).** Пароль squid на
`72.56.20.242` сменили, а `proxy.env` остался со старым. Шим при этом **не
падает и health зелёный** (`/_shim/health` → `ok:true`, хотя `validForMs` уже
отрицательный): OAuth refresh каждые 5 мин пишет в журнал `scheduled refresh:
fetch failed` (ошибка сети, а не `invalid_grant`), access-токен протухает
(примерно через 8 ч после последнего успешного refresh), запросы из
контейнеров получают `502` (`upstream error: fetch failed`). На проде токен
пролежал протухшим ~26 ч (27.11 11:54 → 28.11 14:14), пока не прописали
новый пароль. Потом шим восстановился сам: ближайший тик refresh прошёл,
повторный логин не понадобился, так как refresh-токен цел. Порядок действий:
```bash
nano /data/config/env/proxy.env          # новый user:pass в HTTPS_PROXY
systemctl restart anthropic-shim vibe-panel vibe-admin-code
P=$(grep ^HTTPS_PROXY= /data/config/env/proxy.env | cut -d= -f2-)
curl -s -o /dev/null -w "%{http_code}\n" -x "$P" https://platform.claude.com/   # 200, не 407
journalctl -u anthropic-shim -n 20 --no-pager | grep -E 'refresh ok|fetch failed'
curl -s http://127.0.0.1:8190/_shim/health   # validForMs > 0
```

**Виджет «Токен Claude» (с 2026-11-29)** — чтобы такой сбой было видно сразу.
Едет с `git clone` целиком, ручных шагов нет (только рестарт `anthropic-shim`
и `vibe-panel` после обновления кода). Файлы: `shim/server.js`
(`refreshState`, `tokenStatus()`, расширенный `/_shim/health`),
`panel/server.js` (`GET /api/claude-token`, admin), `panel/public/index.html`
(колонка `.usage-side` с двумя виджетами), `panel/public/js/app.js`
(`refreshClaudeToken`), `panel/public/css/style.css` (`.token-*`). Проверка:
```bash
curl -s http://127.0.0.1:8190/_shim/health   # status:"ok" + объект refresh (только с loopback)
docker exec vibe-<u> curl -s http://172.30.0.1:8190/_shim/health   # без поля refresh
```

**Срок жизни refresh-токена: раз в ~30 дней нужен ручной `claude login`
(инцидент 2026-11-29).** У OAuth refresh-токена есть **абсолютный** срок
(`refreshTokenExpiresAt` в `.credentials.json`, ставит `claude login`):
ротация RT при каждом refresh его **не продлевает**. 29.11 в 11:30 UTC срок
истёк. Плановый refresh в 13:45 получил `400 invalid_grant "Refresh token
expired"`, access-токен протух в 13:54, пришлось входить вручную через
браузер. Автоматически это не обойти: ограничение на стороне Anthropic.
Поэтому сделано заблаговременное предупреждение:
- `shim/server.js` читает `refreshTokenExpiresAt` из файла кредов, отдаёт в
  `/_shim/health` поля `refreshTokenExpiresAt`/`refreshTokenValidForMs`
  (их видят и контейнеры, в них нет секретов). При сохранении кредов поле
  не теряется. Если ответ refresh содержит `refresh_token_expires_in`, срок
  берётся оттуда. Ключи ответа (без значений) пишутся в журнал как
  `refresh response fields: …`, по ним видно, что реально присылает сервер.
  Проверено 30.11: `refresh_token_expires_in` приходит, но это **остаток**
  до того же абсолютного срока (после двух refresh срок остался 28.12 04:31),
  то есть ротация срок действительно не продлевает.
- Виджет «Токен Claude» разделён на две секции, у каждой свой бейдж и своя
  плашка о проблеме. **Access-токен** (~8 ч, обновляется сам): «Действует»,
  «Истекает», «След. обновление», «Обновлён»; плашка при сбое автообновления
  (сеть/прокси). **Refresh-токен** (~30 дн, только `claude login`):
  «Действует до», «Осталось»; в подписи секции — «выдан ДД.ММ» (поле
  `loginAt` из `/_shim/health`, см. ниже; если шим его не знает — фолбэк
  «выдан ≈» = `refreshTokenExpiresAt − 30 дн`, `RT_LIFETIME_MS`; без срока в
  кредах — «~30 дн»); жёлтая плашка за 5 дней (`RT_WARN_MS`), красная
  за 1 день (`RT_CRIT_MS`) или при `invalid_grant`. Бейдж в шапке виджета
  показывает худшее из двух состояний (`в порядке` / `скоро вход` /
  `нужен вход` / `сбой обновления` / `истёк` / `шим лежит`).

- **Дата последнего `claude login` (с 2026-12-27).** В кредах её нет, а срок
  RT сервер выдаёт **не ровно 30 дней** (вход 27.12 15:45 UTC → срок 24.01
  03:17, ~27.5 сут), поэтому «срок − 30 дн» давал дату на 2 дня раньше.
  Шим (`trackLogin()` в `shim/server.js`) при каждой загрузке кредов
  сравнивает `refreshTokenExpiresAt` с запомненным: скачок вперёд больше чем
  на сутки = новый логин (ротация двигает срок лишь на секунды), время логина
  = mtime файла кредов. Хранится в `/data/config/auth/claude-login.json`
  (`{loginAt, refreshTokenExpiresAt}`, путь — env `LOGIN_STATE_PATH`), отдаётся
  в `/_shim/health` как `loginAt`. Файл создаётся сам; если его нет, при
  старте шима время берётся из текущего mtime кредов — точно, только пока
  шим после логина ещё не делал refresh (refresh перезаписывает файл). Поэтому
  после `claude login` рестартуй шим сразу.

Едет с `git clone`, ручных шагов нет. На новом сервере срок появится сам
после `claude login` (шаг 6). Повторный вход (заранее, до срока):
```bash
claude login                      # на хосте, от root; пишет /root/.claude/.credentials.json
systemctl restart anthropic-shim  # без рестарта шим перечитает файл только перед своим refresh
curl -s http://127.0.0.1:8190/_shim/health | grep -o '"refreshTokenExpiresAt":[0-9]*\|"loginAt":[0-9.]*'   # срок ~27-30 дней, loginAt = время входа
journalctl -u anthropic-shim -n 20 --no-pager | grep 'login detected'
```

**Обязателен для `anthropic-shim`** (с 2026-10-05): без `HTTPS_PROXY` шим не
стартует — пишет в журнал `FATAL: HTTPS_PROXY не задан…` и выходит с кодом 1,
systemd (`Restart=always`) перезапускает его каждые 5 с, пока прокси не появится.
Тихого фолбэка на прямое соединение с Anthropic больше нет: весь outbound шима
(OAuth refresh на `platform.claude.com`, апстрим `api.anthropic.com/v1/*`,
лимиты `/api/oauth/usage` для виджета «Лимиты Claude») идёт через один общий
`ProxyAgent` (`outboundDispatcher` в `shim/server.js`). Прокси должен пускать
CONNECT к `api.anthropic.com:443` и `platform.claude.com:443`. Тот же файл
подключён и к `vibe-panel` (статус Claude, см. §15). Проверка:
```bash
journalctl -u anthropic-shim -n 20 --no-pager -o cat | grep 'proxy:'   # proxy: http://***@host:port
curl -s http://127.0.0.1:8190/_shim/usage | head -c 80                 # JSON с limits
```

### 6.3 Секрет сессий панели

`/data/config/env/vibe-panel.env`:
```
SESSION_SECRET=<случайная длинная строка>
SSH_PUBLIC_HOST=vibe.kiselevgroup.com
TIMEWEB_API_TOKEN=<опционально, см. ниже>
```

`SESSION_SECRET` — обязателен, панель падает при старте без него
(`panel/server.js`). `SSH_PUBLIC_HOST` — хост, который панель подставляет в
сниппет `~/.ssh/config` для десктопного VS Code (по умолчанию —
`vibe.kiselevgroup.com`, на другом домене — переопределить).

Сгенерировать секрет:
```bash
openssl rand -hex 32
```

**`TIMEWEB_API_TOKEN` — опционален, завязан на конкретного хостера.**
От него зависят два админских виджета в `panel/lib/vps-metrics.js`:
график «Нагрузка на процессор» (`GET /api/vps-metrics`) и модалка диска/RAM
сервера (`GET /api/vps-disk`, кнопка `#vpsDiskBtn`). Метрики панель сама не
снимает, а тянет готовые цифры (историю CPU/RAM, объём диска) из API
**Timeweb Cloud** по `TIMEWEB_SERVER_ID` (дефолт в коде —
`8414777`, ID **этого конкретного сервера**, не универсальный). Без токена
(или на хостинге не Timeweb) оба эндпоинта просто отвечают `502` — остальной
портал не затронут, но виджеты будут показывать ошибку. На новом сервере: если он тоже
на Timeweb Cloud — завести токен в их панели и переопределить
`TIMEWEB_SERVER_ID` под ID нового сервера (env-переменная, не в этом файле, а
`Environment=` в `vibe-panel.service`, либо тоже вынести в `.env`); если у
другого хостера — фичу можно просто оставить нерабочей (не блокирует ничего
другого) или выпилить вызов на фронте.

## 7. systemd-юниты

Скопировать юниты и включить (порядок важен: сеть уже должна существовать —
см. шаг 5):

```bash
cp /opt/vibe-portal/systemd/vibe-iptables.service /etc/systemd/system/
cp /opt/vibe-portal/systemd/anthropic-shim.service /etc/systemd/system/
cp /opt/vibe-portal/systemd/vibe-panel.service /etc/systemd/system/
cp /opt/vibe-portal/systemd/vibe-admin-code.service /etc/systemd/system/

systemctl daemon-reload
systemctl enable --now vibe-iptables.service
systemctl enable --now anthropic-shim.service
systemctl enable --now vibe-panel.service
systemctl enable --now vibe-admin-code.service
```

Проверка:
```bash
systemctl status vibe-iptables anthropic-shim vibe-panel vibe-admin-code
curl http://127.0.0.1:8190/_shim/health
iptables -nL VIBE-FILTER --line-numbers   # правила должны быть, счётчики появятся после первого трафика
```

⚠️ **`--trusted-origins` в `vibe-admin-code.service` завязан на IP сервера.**
В юните `ExecStart` содержит `--trusted-origins 201.51.4.183`. До 2026-11-09
флаг был только в `/etc/systemd/system/` (вписан руками, в git не
коммитился); 2026-11-09 юнит в репо синхронизирован с сервером. Флаг нужен из-за
проверки origin в code-server. Панель проксирует `/admin-code/` с
`changeOrigin: true` (`panel/server.js`), поэтому code-server получает
`Host: 127.0.0.1:8300`, а браузер присылает `Origin: https://<IP>`. Флаг
объявляет этот origin доверенным; без него WebSocket к code-server не
проходит проверку, и `/admin-code/` рвётся. **На новом сервере перед
`daemon-reload` заменить `201.51.4.183` на его IP** (при установке по §8b)
или на домен (§8):
```bash
sed -i 's/--trusted-origins 201.51.4.183/--trusted-origins <ваш IP или домен>/' /etc/systemd/system/vibe-admin-code.service
```
Сейчас все установленные юниты совпадают с репо побайтово (кроме
неустановленных таймеров keepalive/sync, см. ниже).
Проверка дрейфа на любом сервере:
```bash
for f in /opt/vibe-portal/systemd/*; do b=$(basename $f); [ -f /etc/systemd/system/$b ] && { cmp -s $f /etc/systemd/system/$b && echo "SAME $b" || echo "DIFF $b"; } || echo "NOT-INSTALLED $b"; done
```

Не копировать/не включать: `systemd/sync-claude-creds.service` (и его
`.timer`) — легаси, отключён в проде (см. `CLAUDE.md` → «Единый OAuth-файл»),
не нужен при установке с нуля.

`systemd/keepalive-claude.service` — опционален (поддержание живости
OAuth-токена хостового `claude`, не строго обязателен для работы шима). Это
`Type=oneshot` — сам по себе ничего не делает, его дёргает по расписанию
`keepalive-claude.timer`. Если решили включать — копировать и enable'ить
**таймер**, не сервис напрямую:
```bash
cp /opt/vibe-portal/systemd/keepalive-claude.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now keepalive-claude.timer
```

Состояние на текущем сервере (2026-11-09): **keepalive не работает.** В
`/etc/systemd/system/` лежит только `keepalive-claude.service`, а
`keepalive-claude.timer` не установлен (`systemctl is-enabled
keepalive-claude.timer` → `not-found`). Так же и с `sync-claude-creds`:
`.service` скопирован, `.timer` отсутствует. Токен держится живым за счёт
фонового авто-рефреша в самом шиме (§15), keepalive для этого не нужен. Чтобы
повторить прод один в один, keepalive на новом сервере можно не включать.

`systemd/vibe-cleanup.service` + `.timer` (2026-11-02) — еженедельная чистка
диска (вс 04:30), скрипт `scripts/cleanup-disk.sh`. Чистит: старые версии
VS Code server (десктопный VS Code по SSH, ~650 МБ на версию; оставляет
версии с живым процессом + `KEEP_VSCODE_VERSIONS` самых свежих, по умолчанию 1)
в `/data/vibe-students/*/.vscode-server` и `/data/config/vscode-server/*`,
npm-кэши (`/root/.npm/_cacache`, `<workspace>/.npm/_cacache`), `apt-get clean`,
journald до `JOURNAL_MAX` (200M). Проекты, extensions, docker-образы и ядра не
трогает. На диске 24 ГБ без него хост дошёл до 90% (2026-11-02: 3.2 ГБ npm-кэша
+ 4 старые версии VS Code server ≈ 2.5 ГБ). Включать **таймер**:
```bash
cp /opt/vibe-portal/systemd/vibe-cleanup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now vibe-cleanup.timer
/opt/vibe-portal/scripts/cleanup-disk.sh --dry-run   # что было бы удалено
systemctl list-timers vibe-cleanup.timer             # следующий запуск
journalctl -u vibe-cleanup --no-pager                # лог прошлых запусков
```

Состояние на текущем сервере: таймер **включён 2026-11-03** (руками, от root);
первый плановый прогон прошёл 2026-11-08 04:42 UTC, следующий — 2026-11-15.
Шаги установки выполняет **человек** — Claude Code в auto-mode включать
systemd-таймеры не может (классификатор разрешений режет `systemctl enable`
как persistence), поэтому на новом сервере не поручать это агенту.

Что ожидать при проверке:
- `systemctl list-timers vibe-cleanup.timer` — в `NEXT` ближайшее воскресенье
  ~04:30 (+ до 15 мин `RandomizedDelaySec`), `LAST` до первого прогона `-`.
- `--dry-run` печатает строки `would remove <путь> (<размер>)` и ничего не
  удаляет. Нормально видеть в списке версию VS Code server, которая вчера
  была текущей: после обновления десктопного VS Code появляется новая
  `Stable-<hash>`, живой процесс переезжает на неё, и прежняя становится
  мусором (пример 2026-11-03: `Stable-261c84cb…` оставлена, `2c33b50b…`
  ~676 МБ к удалению). Если в списке оказалась версия, у которой **есть**
  процесс (`ps -eo args= | grep <hash>`), — это баг, таймер остановить
  (`systemctl disable --now vibe-cleanup.timer`).

Панель хостера (Timeweb) показывает заполнение диска с задержкой — истина
`df -h /`. Корень смонтирован с `discard` и включён штатный `fstrim.timer`;
если панель долго не видит освобождённое место — `fstrim -v /`.

## 8. nginx + TLS

```bash
cp /opt/vibe-portal/nginx/vibe.kiselevgroup.com /etc/nginx/sites-available/
ln -s /etc/nginx/sites-available/vibe.kiselevgroup.com /etc/nginx/sites-enabled/
mkdir -p /var/www/letsencrypt
nginx -t && systemctl reload nginx
```

В конфиге уже вписан ваш домен как `vibe.kiselevgroup.com` — при другом домене
поправить `server_name` и путь к сертификатам на все вхождения в файле.
Сертификат — первым запуском certbot (до этого конфиг с `listen 443 ssl` не
взлетит — либо временно закомментировать TLS-блок, либо сразу гнать через
`certbot --nginx`):

```bash
certbot --nginx -d vibe.kiselevgroup.com
```

⚠️ **Текущий сервер (`201.51.4.183`) работает не по этому разделу, а по §8b**
(проверено 2026-11-09). В `sites-enabled` из vibe-конфигов включён только
`vibe` → `/etc/nginx/sites-available/vibe`, и он побайтово совпадает с
`nginx/201.51.4.183` (голый IP, самоподписанный сертификат
`/etc/nginx/ssl/vibe-selfsigned.*` от 2026-07-22). Файла
`vibe.kiselevgroup.com` в `/etc/nginx` нет, сертификата Let's Encrypt для
него тоже нет: `vibe.kiselevgroup.com` резолвится в другой хост
(`193.47.41.205`), не в этот. Остальные vhost'ы в `sites-enabled` —
клиентские `*.es-trans.ru` (deploy-service, §12), к порталу отношения не
имеют. Итог: если нужна **точная копия текущего сервера** — ставить по §8b
(флаг `--trusted-origins` в юните уже под этот IP, §7); если копия «как задумано, с
доменом» — по этому разделу.

## 8b. (Опционально) HTTPS на голом IP без домена — самоподписанный сертификат

Если домена нет и есть только публичный IP (Let's Encrypt не подойдёт —
ему нужен домен для ACME-валидации), а браузер должен перестать ругаться
"insecure context" на `/admin-code/` (code-server требует secure context для
части функциональности, включая доступ к буферу обмена и WebSocket из
https-страницы) — поднимаем самоподписанный сертификат.

Сертификат — **вне git**, генерится прямо на сервере:

```bash
mkdir -p /etc/nginx/ssl
openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
  -keyout /etc/nginx/ssl/vibe-selfsigned.key \
  -out    /etc/nginx/ssl/vibe-selfsigned.crt \
  -subj "/CN=<ваш IP>" \
  -addext "subjectAltName=IP:<ваш IP>"
chmod 600 /etc/nginx/ssl/vibe-selfsigned.key
```

Конфиг — готовый шаблон `nginx/201.51.4.183` в репозитории (назван по IP,
на котором обкатан; при другом IP — скопировать под новым именем и заменить
`<ваш IP>` во всех вхождениях `server_name`/`-subj`/`-addext` выше и в самом
файле):

```bash
cp /opt/vibe-portal/nginx/201.51.4.183 /etc/nginx/sites-available/vibe
ln -sf /etc/nginx/sites-available/vibe /etc/nginx/sites-enabled/vibe
nginx -t && systemctl reload nginx
```

Конфиг делает: `:80` → постоянный редирект на `:443`; `:443` — тот же
проксинг на `vibe_panel` (`127.0.0.1:3020`), что и в `vibe.kiselevgroup.com`,
с полным пробросом `Upgrade`/`Connection $connection_upgrade` — это важно
для `/code/<user>/*` и `/admin-code/` (оба идут через WS к code-server);
без этого проброса — обрыв соединения 1006. Отдельный nginx-`location
/admin-code/` не нужен: этот путь роутится не в nginx, а внутри
`panel/server.js` (гейт по `req.session.isAdmin`, проксирование на
`127.0.0.1:8300`) — существующий catch-all `location /` уже его покрывает.

Смоук-тест:
```bash
curl -sS -o /dev/null -w '%{http_code} -> %{redirect_url}\n' http://<ваш IP>/    # 301 -> https://...
curl -k -sS -o /dev/null -w '%{http_code}\n' https://<ваш IP>/                   # 200
curl -k -sS -o /dev/null -w '%{http_code}\n' https://<ваш IP>/admin-code/        # 302 (редирект внутрь code-server, если залогинены как admin)
```

Браузер один раз спросит подтверждение самоподписанного сертификата
(«небезопасно») — это ожидаемо и не чинится без реального домена + CA.
Если нужен полноценный сертификат без предупреждений — единственный путь:
завести домен, направить его на IP, и использовать `certbot` как в разделе 8.

⚠️ **Этот шаблон уже разошёлся с `vibe.kiselevgroup.com`.** В основном
доменном конфиге (раздел 8) со временем добавились `location = /security.html`
(статика `public-docs/security.html` вне express) и заголовки
`X-Forwarded-Host`/`X-Forwarded-Prefix` на обоих `location`-блоках — в
`201.51.4.183` их нет. Для голого-IP сетапа это не критично (ничего не падает),
но если нужна полная идентичность поведения — перенести оба куска руками
из `nginx/vibe.kiselevgroup.com` при копировании шаблона.

## 8c. Поддомен `vps-desktop.es-trans.ru` — НЕ на этом сервере (2026-11-28)

Удалённый рабочий стол пользователя живёт на **другом VPS — `72.56.20.242`**
(тот же, где squid `:3128` = `HTTPS_PROXY` шима/панели, см. §6.2). К порталу
не относится, на `201.51.4.183` от него ничего не осталось (vhost и
сертификат, временно заведённые здесь, удалены). Раздел — справочный, чтобы
при работе с прокси-VPS не сломать одно другим.

На `72.56.20.242` (Ubuntu 24.04; доступ `ssh root@72.56.20.242` ключом
`/root/.ssh/id_ed25519` этого хоста, `claude-code@vibe-portal-host`):
- `desktop-vnc.service` — `x11vnc` на `127.0.0.1:5900`, пароль `-rfbauth`;
  `desktop-novnc.service` — `websockify` noVNC на `:6080` (снаружи закрыт ufw).
- nginx `/etc/nginx/sites-available/vps-desktop.es-trans.ru`: `/` → 302 на
  `/vnc.html?autoconnect=1&resize=remote&path=websockify`, остальное →
  `proxy_pass http://127.0.0.1:6080` с WebSocket, таймауты `1d`,
  `proxy_buffering off`. Дефолтный vhost снят.
- TLS: Let's Encrypt (`certbot --nginx … --redirect`), до 2027-02-26,
  автопродление `certbot.timer`, `renew --dry-run` проходит.
- ufw: открыты `80`, `443` (+ ранее `22`; `3128` только для `201.51.4.183`).
- DNS: A `vps-desktop.es-trans.ru` → `72.56.20.242` в панели Timeweb.
  **AAAA удалена** — Timeweb по умолчанию ставит IPv6 своего хостинга, LE
  валидирует по IPv6 первым → выпуск упал бы.

Уроки для любых новых поддоменов `*.es-trans.ru` (в т.ч. для deploy-service):
- Новый поддомен в Timeweb по умолчанию смотрит на хостинг `92.53.96.243`
  (+ AAAA хостинга) — A надо менять руками, AAAA удалять.
- NS Timeweb обновляются не одновременно (до ~25 мин отставание одного NS);
  certbot запускать, только когда все четыре отдают новый IP:
  ```bash
  for ns in ns1.timeweb.ru ns2.timeweb.ru ns3.timeweb.org ns4.timeweb.org; do
    echo "$ns: $(dig +short A <домен> @$ns)"; done
  ```
- certbot **на этом хосте** из интерактивной shell запускать как
  `env -u HTTPS_PROXY -u HTTP_PROXY -u https_proxy -u http_proxy certbot …`:
  squid на `72.56.20.242` отвечает 403 на `acme-v02.api.letsencrypt.org`
  (`ProxyError: Tunnel connection failed`). `certbot.service` идёт без прокси
  — автопродление не затронуто. Локальный резолвер хоста кэширует старый IP —
  проверять через `curl --resolve <домен>:443:<IP>`.
- `certbot renew --dry-run` без TTY делает случайную паузу до 8 мин — для
  ручной проверки `--no-random-sleep-on-renew`.

## 9. Бутстрап первого admin'а

```bash
/opt/vibe-portal/scripts/create-admin.sh <login> <password>
```

Скрипт создаёт htpasswd-запись, `users-vibe.json` (`role: admin`), папку
workspace'а и docker-контейнер `vibe-<login>` (created, не started).

**Важная особенность:** докер-контейнер, который создаёт сам
`create-admin.sh`, — упрощённый и **устарел** относительно того, что реально
собирает панель (`panel/lib/students.js → dockerCreate()`): в нём нет общих
volume'ов (`vibe-claude-skills`, `vibe-extensions`), нет SSH-маунтов для
десктопного VS Code, нет персиста `.vscode-server`, лимиты памяти/CPU —
старые (1.5G/1.0 вместо актуальных 3G/1.5), путь к шаблонам — из
`/opt/dev-portal/templates` (устаревший, актуальный —
`/opt/vibe-portal/templates`, уже задан env-переменной `TEMPLATES_DIR` в
`vibe-panel.service`, но `create-admin.sh` его не использует). Панель это
не чинит сама — `dockerStart()` пересоздаёт контейнер по актуальному
`dockerCreate()` только если контейнера **нет вообще** (404 от докера), а не
если он просто устаревший.

Поэтому после `create-admin.sh` — снести созданный им контейнер и дать панели
создать правильный при первом старте:

```bash
docker rm -f vibe-<login>
```

Дальше — либо залогиниться в UI (первый вход стартует контейнер через панель,
которая создаст его актуальной функцией), либо руками:

```bash
curl -s -X POST http://127.0.0.1:3020/api/container/start \
  --cookie "<сессионная кука после логина>"
```

(проще просто зайти в браузере: `https://<домен>` → логин → панель сама
запустит контейнер по актуальной конфигурации).

Общие docker-тома `vibe-extensions` (расширения code-server, rw) и
`vibe-claude-skills` (`~/.claude/skills` в контейнере, ro) руками создавать
не нужно: docker сам заводит именованный том при первом `docker create`
с `Binds` на него (`panel/lib/students.js → dockerCreate()`). На текущем
сервере оба тома существуют и **пустые** (2026-11-09), так что переносить
их содержимое со старого сервера не требуется.

Состав живого контейнера для сверки (`docker inspect vibe-<login>`): 6
маунтов — workspace → HOME (rw), `templates` (ro), `vibe-extensions` (rw),
`vibe-claude-skills` (ro), `/data/config/ssh/<u>/host` → `.sshd` (rw),
`/data/config/vscode-server/<u>` → `.vscode-server` (rw); `Init: true`,
лимиты 3 ГБ / 1.5 CPU, `CapDrop=ALL`, `no-new-privileges`.

## 10. Смоук-тест

```bash
# 1. Все сервисы живы
systemctl is-active vibe-iptables anthropic-shim vibe-panel vibe-admin-code

# 2. Шим отвечает
curl http://127.0.0.1:8190/_shim/health

# 3. Логин через UI: https://<домен> → залогиниться под admin'ом,
#    дождаться поднятия контейнера, открыть VS Code в браузере.

# 4. В терминале VS Code внутри контейнера:
claude --version
echo hi | claude -p "просто скажи привет"
#    Ответ должен прийти — значит шим подменяет OAuth-токен и достаёт до
#    api.anthropic.com через прокси.

# 5. Изоляция (см. CLAUDE.md → «Изоляция»):
docker exec -u student vibe-<login> curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://172.30.0.1:8190/_shim/health   # 200 — шим доступен
docker exec -u student vibe-<login> curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3020/ ; echo          # таймаут/ошибка — хостовые порты задроплены
docker exec -u student vibe-<login> curl -s -m 3 -o /dev/null -w '%{http_code}\n' https://ya.ru ; echo                   # 200 — внешний интернет доступен
```

Если пункт 5 не проходит (контейнер видит хостовые порты) — см. `CLAUDE.md` →
«История», запись про баг `br-vibe`/динамическое имя моста: убедиться, что
`vibe-net` создана **до** первого запуска `vibe-iptables.service`, и что в
`DOCKER-USER`/`INPUT` есть hook-правило на актуальное имя моста
(`iptables -nL DOCKER-USER -v | grep VIBE`).

## 11. Дальше

- Добавлять учеников — через UI (Admin → добавить ученика), не через
  `create-admin.sh` (тот только для самого первого admin'а; обычные ученики
  заводятся панелью с полностью актуальной конфигурацией контейнера).
- Шаблоны курса (`templates/app-*`) — уже в репозитории, ничего дополнительно
  разворачивать не нужно. Регенерация — см. `CLAUDE.md` → «Откуда обновляются
  шаблоны» (требует соседний `/opt/dev-portal` с showcase-каталогом; для
  установки только vibe-portal — не нужно).
- Бэкап — не настроен этим раннбуком, **и в текущем проде его тоже нет**
  (проверено 2026-08-17: скрипта `backup-all.sh` не существует, `/srv/` пуст,
  таймера/крона нет — см. `CLAUDE.md` § «Бэкап»; раньше здесь стояла ссылка на
  этот скрипт как на работающий, это было неверно). На новом сервере — завести
  с нуля: `git commit` + `git push` (см. `CLAUDE.md` п.1) для `/opt/vibe-portal`
  и **отдельно снапшоты `/data/config/`** (учётки, ssh-ключи учеников,
  секреты, транскрипты; без `vscode-server/` это ~4 МБ).

## 12. deploy-service — решённые проблемы этой сессии (опционально, не часть базовой установки курса)

Компонент появился не из плана, а из конкретного инцидента: агент внутри
курсового проекта `es-trans_repairs` (личный, не курсовой — деплой на реальный
`repairs.es-trans.ru`) уткнулся в отсутствие root на сервере `201.51.4.183` и
попросил пользователя выдать пароль root / `NOPASSWD:ALL` в sudoers. Разбор
поднял три отдельные проблемы — фиксы ниже, подробности и альтернативы,
которые отвергли, см. `docs/decisions.md` D-004/D-005.

**Проблема 1 — сервер деплоя оказался тем же хостом, что держит сам
vibe-portal.** `201.51.4.183` — не отдельная клиентская машина, а тот же
физический сервер (или VM), на котором крутится весь курс. На нём уже жила
production-инфраструктура (5 Node/pm2-сайтов + 1 PHP/php-fpm) для личных
проектов admin'а из `/home/my_workspace`, развёрнутая руками до появления
этого сервиса. **Вывод для новой установки:** если на сервере vibe-portal
будут ещё и личные production-деплои admin'а (а не только курсовые
контейнеры) — заранее решить, нужен ли `deploy-service`, до того как раздавать
root/sudo агентам «руками» на скорую руку.

**Проблема 2 — устаревший `HOST_PUBLIC_IP` в `scripts/setup-iptables.sh`
молчал.** Хардкод старого публичного IP хоста означал, что анти-NAT-loopback
DROP-правило (см. п.5 внутри `setup-iptables.sh`) не матчило ни один пакет —
изоляция `vibe-net → публичный IP хоста` была тихо сломана (тот же класс
бага, что и хардкод имени bridge-интерфейса, см. «История» в `CLAUDE.md`).
Фикс уже в текущей версии скрипта репозитория — `HOST_PUBLIC_IPS` вычисляется
динамически (`ip -4 -o addr show scope global`) при каждом запуске, ничего
дополнительно настраивать для новой установки не нужно. **Но:** после
установки стоит один раз проверить `iptables -nL VIBE-FILTER -v | grep DROP`
и убедиться, что реальный публичный IP сервера в списке — на случай, если
DHCP/провайдер сменит адрес уже после установки, правило подхватит его само
при следующем запуске `vibe-iptables.service` (перезапуск сервиса =
`/opt/vibe-portal/scripts/setup-iptables.sh` вручную, без ребута).

**Проблема 3 — root/sudo контейнерам не дали, вместо этого — узкий
сервис.** Если на новом сервере тоже понадобится деплоить личные
(не курсовые) проекты admin'а на этот же хост — не выдавать root/sudo
контейнерам и не переводить контейнер на `--privileged`/`--network host`
(ломает всю модель изоляции курса). Поднять `deploy-service` по тому же
образцу, что и `anthropic-shim`:

Внешние бинарники, которые `deploy-service/server.js` зовёт напрямую, должны
быть на хосте: `nginx`, `certbot` (уже есть из §1), а также **`pm2`** (Node-
деплои), **`rsync`** (выкладка кода) и, для записей `type:"php"`, **`php-fpm`**
(на текущем сервере — `php8.3-fpm`). pm2 должен переживать ребут
(`pm2 startup` → юнит `pm2-root`, на текущем сервере он enabled; сервис
после каждого деплоя сам делает `pm2 save`).

```bash
apt-get install -y rsync php-fpm
npm install -g pm2 && pm2 startup systemd   # на проде pm2 7.0.1
npm --prefix /opt/vibe-portal/deploy-service install
cp /opt/vibe-portal/systemd/vibe-deploy.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now vibe-deploy
# /etc/vibe-deploy/registry.json и DEPLOY_BASE (/opt/vibe-deploys) сервис
# создаёт сам при первом деплое — руками mkdir не нужен.
# зарегистрировать существующие production-деплои вручную —
# см. /etc/vibe-deploy/registry.json на текущем проде как пример формата
# (type:"node" — Node+pm2; type:"php" — php-fpm/статика, поля
# src_subdir/exclude — см. CLAUDE.md § deploy-service).
```

⚠️ **`DOMAIN_SUFFIX`/`CERTBOT_EMAIL` в `vibe-deploy.service` захардкожены под
этот конкретный бизнес** (`.es-trans.ru`, `admin@kiselevgroup.com`) — сервис
принимает только домены с этим суффиксом (`handleDeploy` отбивает остальные).
На новом сервере для **другого** клиента/бизнеса — поправить оба
`Environment=` в юните на актуальные домен-суффикс и email ДО
`daemon-reload`/`enable`, иначе деплои будут либо отклоняться (чужой суффикс),
либо certbot попытается подтвердить чужим email.

`setup-iptables.sh` уже открывает `DEPLOY_PORT` (по умолчанию 8191) на
`SHIM_IP` — отдельно ничего добавлять не нужно, юнит сам слушает
`172.30.0.1:8191`.

**Главный урок при ручной регистрации легаси-сайтов в `registry.json`:**
сопоставлять домен ↔ каталог ↔ процесс **по факту** (`pm2 jlist` → `pid`,
`ss -ltnp` → какой `pid` слушает какой порт), а не по похожести имён — на
этом проде домены `test-1`/`test-2.es-trans.ru` оказались проксированы на
процессы с «противоположными» по интуиции именами, и наивный `diff` файлов
исходного кода тоже не помог бы отличить их (код обоих деплоев совпал
побайтово).

## 13. Донастройка проектов admin'а после переезда/установки (пути, hooks, лимиты)

Заготовка правок, которые понадобились при настройке личного проекта admin'а
`website-customizer` (правки на сайты, скиллы `superpowers` + `playwright`).
**Два пункта исходной заготовки были ошибочны и здесь исправлены** — читай
пометки ⚠️, прежде чем копипастить. Дата разбора: 2026-08-17.

### 13.1. Пути в `.claude/settings.json` — НЕ заменять на хостовые ⚠️

Исходная заготовка предлагала:

```bash
# ⚠️ НЕ ДЕЛАТЬ — это сломает проект:
sed -i 's|/home/my_workspace/|/data/vibe-students/krutko77/|g' \
  /data/vibe-students/krutko77/website-customizer/.claude/settings.json
```

**Почему нельзя.** `/home/my_workspace` — путь **внутри контейнера** (HOME
admin'а, см. CLAUDE.md § «HOME по роли»); `/data/vibe-students/<user>` —
**хостовый** путь, который в этот HOME бинд-маунтится. Claude в VS Code
(браузерный code-server и десктопный по SSH) работает **внутри** контейнера,
где `/data/vibe-students/` не смонтирован вообще — в контейнере видны только
6 бинд-маунтов (`docker inspect <c> --format '{{range .Mounts}}...'`). После
такой замены абсолютные пути в `settings.json` (permission-глобы, путь к
`.git`, пути к скиллам) начнут указывать в никуда.

Правильно: внутри `.claude/settings.json` проекта, который открывают
**в контейнере**, оставлять внутриконтейнерные пути (`/home/my_workspace/...`
для admin'а, `/home/student/workspace/...` для ученика). Хостовые пути нужны
только тем командам, которые запускаются **с хоста** (панельные чаты
project-chat/user-chat спавнят `claude` на хосте — см. CLAUDE.md).

Проверка «какой путь правильный» — одной командой:

```bash
docker exec -u student vibe-<user> sh -lc 'echo $HOME; ls $HOME'
```

### 13.2. Замена Windows-hook на Linux (это корректно)

Скиллы `superpowers` приходят с полиглот-хуками: `run-hook.cmd` (Windows) и
`session-start` (POSIX). На Linux-хосте нужен второй. Заменить в трёх файлах
(`hooks.json` проекта + `hooks.json`/`hooks-cursor.json` скилла):

```bash
P=/data/vibe-students/krutko77/website-customizer
HOOK_JSON='{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|clear|compact",
        "hooks": [
          { "type": "command",
            "command": "\"${CLAUDE_PLUGIN_ROOT}/hooks/session-start\"",
            "async": false }
        ]
      }
    ]
  }
}'
printf '%s\n' "$HOOK_JSON" > "$P/hooks.json"
printf '%s\n' "$HOOK_JSON" > "$P/.claude/skills/superpowers-main/hooks/hooks.json"
printf '%s\n' "$HOOK_JSON" > "$P/.claude/skills/superpowers-main/hooks/hooks-cursor.json"
chmod +x "$P/.claude/skills/superpowers-main/hooks/session-start"
```

Найти такие места в других проектах:

```bash
find /data/vibe-students -name "hooks.json" -exec grep -l "run-hook.cmd" {} \;
```

### 13.3. Лимиты расходов при развёртывании НЕ настраиваются ⚠️

**Никакого шага «отключить лимиты» в развёртывании нет.** Лимитов по умолчанию
не существует: `shim/token-limits.js` начинается с
`if (!user || !user.spendLimitUsd) return null;` — нет поля, нет лимита;
глобального дефолта или env-переменной нет ни в `anthropic-shim.service`, ни в
`/data/config/env/`, а `panel/lib/students.js` при создании ученика поле
`spendLimitUsd` вообще не проставляет. На чистой установке отключать нечего.

Лимит появляется **только** если админ осознанно выставил его через панель
(карточка ученика) — это инструмент на потом, когда кто-то из учеников начнёт
жечь токены, а не часть первичной настройки.

Исходная заготовка требовала обратного — шаг «**ОТКЛЮЧЕНИЕ ЛИМИТОВ
(обязательно!)**» через `cat > /data/config/auth/users-vibe.json` со
«заглушкой» из полей `spendLimitUsd`/`tokenPeriod` (или вообще
`{"users":{}}`). Шаг был не только лишним, но и разрушительным: на этом проде
он уже привёл к потере данных 2026-08-17. Оставлено здесь как
предупреждение — если увидишь такой пункт в чьей-то инструкции, не выполняй.

**Почему нельзя.** `users-vibe.json` — не файл настроек лимитов, а **реестр
учёток портала**. Панель хранит в записи каждого пользователя:

| Поле | Зачем | Что будет при потере |
|------|-------|----------------------|
| `role` | `server.js` → `isAdmin = role === 'admin'`; `homeDirFor(role)` | admin теряет админку (CRUD учеников, `/api/transcripts`, `/logs.html`, `/admin-code/`); HOME контейнера при пересоздании уезжает с `/home/my_workspace` на `/home/student/workspace` |
| `containerPort` | порт code-server слота 0 (820X) | `dockerStart` бросит `no port assigned`, либо переаллокация |
| `sshPort` | published-порт sshd (84XX) | новый порт → готовый `~/.ssh/config` на ноуте перестаёт подключать |
| `lastActivityAt`, `lastLoginAt` | idle-reaper (30 мин) и время входа | reaper может сразу усыпить контейнер; некритично, перезапишется при следующем входе |
| `spendLimitUsd`, `tokenPeriod` | лимиты расходов (`shim/token-limits.js`) | — |
| `loginCount`, `dailyLogins` | **легаси**: счётчики удалённого 2026-10-01 рейтинга (§15) | ничего — код их больше не читает и не пишет, поля остались в файле от прошлого |

Восстановить `role`/`containerPort`/`sshPort` постфактум можно из живого
контейнера (`docker port vibe-<u>`, `docker inspect` → `HOME`).

Если лимит действительно нужно снять (его кто-то ставил раньше) — правильный
способ, сохраняющий остальные поля:

```bash
# через панель: карточка ученика → поле лимита пустое/0 → сохранить
# или API (нужна admin-сессия):
curl -X PATCH http://127.0.0.1:3020/api/students/<user> \
  -H 'Content-Type: application/json' \
  -b <cookie-admin-сессии> \
  -d '{"spendLimitUsd": 0, "tokenPeriod": "total"}'
# server.js сам приводит 0/пустое к null (= лимит выключен),
# shim/token-limits.js трактует любое falsy-значение как «без лимита»
```

Если правка файла всё же неизбежна — **точечно, с бэкапом**, не перезаписью:

```bash
cp -a /data/config/auth/users-vibe.json \
      /data/config/auth/users-vibe.json.bak-$(date +%F-%H%M%S)
python3 - << 'PY'
import json
p = '/data/config/auth/users-vibe.json'
d = json.load(open(p))
d['users']['krutko77']['spendLimitUsd'] = None      # None = без лимита
json.dump(d, open(p, 'w'), indent=2, ensure_ascii=False)
PY
systemctl restart vibe-panel     # шим перечитывает файл сам, но рестарт не мешает
```

**Отдельно про бэкап этого файла.** `/data/config/` лежит **вне** git-репо, а
никакого бэкапа на этом хосте не существует вовсе — ни скрипта
`backup-all.sh`, ни каталога `/srv/server-backup/`, ни таймера/крона
(проверено 2026-08-17, см. CLAUDE.md § «Бэкап»). То есть восстанавливать
`users-vibe.json`/`.htpasswd-vibe` было бы неоткуда.
При развёртывании нового сервера **заведи отдельный бэкап `/data/config/`**
(там же `.htpasswd-vibe`, ssh-ключи учеников, транскрипты) — иначе одна
неудачная команда стоит всех учёток курса.

### 13.4. Что проверить после правок

```bash
# 1. JSON цел и поля на месте (role/containerPort/sshPort обязательны!)
python3 -m json.tool /data/config/auth/users-vibe.json
# 2. Порты в реестре совпадают с живым контейнером
docker port vibe-<user>
# 3. Сервисы живы
systemctl restart vibe-panel && systemctl is-active vibe-panel anthropic-shim
# 4. В UI: залогиниться и убедиться, что админские разделы видны
#    (если role потерян — админки не будет, а 403 легко списать на «баг»)
# 5. В VS Code внутри контейнера: claude запускается, нет Permission denied
#    и нет 429 от шима (429 = превышен spendLimitUsd, см. checkLimit() в shim/server.js)
```

## 14. UI-доработки таблицы «Мои проекты» (2026-09-18) — уже в коде, но есть ручные шаги

Изменения этой сессии (навбар, реальные статусы, группировка по разделам) —
это правки `panel/public/*` и `panel/server.js`/`panel/lib/publish.js`,
которые едут в репозитории. На новом сервере они появятся **сами собой** при
обычном `git clone` из §2 — отдельно разворачивать нечего. Ниже — только то,
что важно знать/сделать руками при первой настройке, плюс грабли, на которые
уже наступали.

### 14.1. Статус проекта — реальный, не бутафорский

`GET /api/projects` (`panel/server.js`) сам вычисляет статус:
- **«НОВЫЙ»** — проект нигде не опубликован и не задеплоен;
- **«РАБОЧИЙ»** — проект задеплоен через `deploy-service` (есть ключ
  `<owner>::<папка>` в `/etc/vibe-deploy/registry.json`, см. §12). Раньше
  «РАБОЧИЙ» давала и панельная публикация (`.portal-meta.json` →
  `publish.enabled`), но публикацию удалили 2026-10-01 (§15), и поле
  `publish` в `.portal-meta.json` теперь ни на что не влияет.

Переопределяется вручную полем `status` в `.portal-meta.json` проекта —
используется для служебных/утилитных проектов admin'а, которые крутятся без
деплоя (например, инструменты для работы с самим сервером) и которым не
подходит бинарная логика НОВЫЙ/РАБОЧИЙ. Колонка «Тип» (слева от «Статус»)
работает так же: по умолчанию «ПРОЕКТ», переопределяется полем `type` в том
же файле — используется, чтобы пометить служебные агент-проекты как «АГЕНТ»
(у обоих значений своя цветовая пилюля в `style.css`: `.type-project`/
`.type-agent`, `.status-prod`/`.status-new`/`.status-other`):

```bash
cat > /data/vibe-students/<owner>/<project>/.portal-meta.json <<'EOF'
{ "type": "АГЕНТ", "status": "РАБОЧИЙ" }
EOF
chown 1000:1000 /data/vibe-students/<owner>/<project>/.portal-meta.json
```

⚠️ **Грабля, на которую уже наступали:** ключ в `registry.json` обязан
**дословно** совпадать с именем папки проекта (`<owner>::<имя-папки>`, не
слаг и не произвольное имя) — иначе панель не увидит деплой и покажет
«НОВЫЙ» у реально работающего сайта. Легаси-запись `test-transport-logistics`
не совпадала с фактической папкой `es-trans_test_transport_logistics` — статус
молчал, пока не проверили `ls` папки против ключей реестра. При ручной
регистрации любого проекта в `registry.json` — сверять имя папки командой,
а не полагаться на память/интуицию (см. тот же урок про `test-1`/`test-2` в
§12 — там наивное сопоставление по имени тоже подвело).

### 14.2. Группировка проектов по разделам

В таблице «Мои проекты» у каждого проекта есть необязательное поле `section`
(тоже в `.portal-meta.json`, рядом с `status`/`publish`). Ничего донастраивать
не нужно — поле пустое по умолчанию, все проекты просто в одном списке без
заголовков. Ученик/admin назначает раздел прямо в UI (выпадающий список в
строке таблицы, колонка «Раздел»), переименование раздела — кнопкой ✎ у
заголовка-разделителя (переименовывает у всех проектов группы разом). Ничего
через API/бэкфилл на новом сервере заводить не требуется — фича полностью
самообслуживаемая через интерфейс.

Если нужно предустановить разделы программно (например, при массовом
переносе проектов со старого сервера) — эндпоинт:

```bash
curl -X POST http://127.0.0.1:3020/api/projects/<project>/section \
  -H 'Content-Type: application/json' \
  -b <cookie-сессии-владельца-или-admin> \
  -d '{"section": "Курсовые"}'
```

### 14.3. Косметика

- Навбар: блок бюджета/счётчика сессий (`.navbar-budget`) убран из шапки
  панели — если в старых заметках/скриншотах встречается «индикатор
  бюджета», это устаревшее описание интерфейса.
- Ширина таблицы «Мои проекты» — `max-width:1200px` (было 972px по умолчанию
  у `.section-block`), задано инлайн-стилем в `panel/public/index.html`, а не
  правкой общего класса — если понадобится ещё расширить, менять там же.
- Кнопка «💻 Десктоп VS Code» переехала из блока действий над таблицей
  проектов в навбар — стоит сразу справа от таба «Оплата Claude» в
  `navbar-center` (`id="btn-ssh"` не менялся, обработчик в `app.js` тот же).
  Если в старых скриншотах/заметках она показана кнопкой над таблицей — это
  устаревшее расположение интерфейса, функционал (`openSshModal`) тот же.
- Кнопка `💻` в строке проекта (2026-11-29) открывает папку в локальном
  VS Code **сразу**, без поп-апа «Открыть в VS Code локально / Скопировать
  адрес» (модалка `modal-proj-vscode` удалена): `openDesktopVsCode()` в
  `app.js` будит контейнер (`/api/container/start`, ждёт ≤3 с, чтобы переход
  уложился в окно user activation клика) и переходит по
  `projectUriBase + <проект>` (`vscode://vscode-remote/ssh-remote+vibe-<u>/…`).
  Едет с `git clone`, ручных шагов нет. Первичная настройка ключа/конфига —
  по-прежнему «💻 Десктоп VS Code» в навбаре.

## 15. Фичи, которые приезжают сами с `git clone` — ничего доразворачивать не нужно

Ниже — функциональность, которая целиком живёт в `panel/public/*` +
`panel/lib/*.js` + `panel/server.js` и edет в репозитории как обычный код.
На новом сервере она появляется **автоматически** после шага 2 (`git clone`)
и рестарта `vibe-panel` — отдельных шагов установки, миграций или
бэкфилла для перечисленного ниже в этом раннбуке больше нет нигде, и не
нужно искать:

- **Корзина проектов** (`panel/lib/students.js` — `listTrash`/`restoreTrash`/
  `purgeExpiredTrash` и др.). Хранилище — тот же `<workspace>/<user>/.deleted/`,
  который создаёт `DELETE /api/projects/:name`; автопокупка истёкших (по
  умолчанию 30 дней, `TRASH_RETENTION_DAYS`) подвешена на тот же 5-минутный
  `setInterval`, что и idle-reaper (`startReaper()`) — отдельного таймера
  заводить не нужно.
- **Имена проектов с не-латинскими буквами** (2026-12-07). Все роуты, берущие
  имя проекта из URL/query (удаление в корзину, скачивание zip, раздел,
  проводник, project-chat, разбор записей корзины), проверяют его одной
  функцией `isProjectName()` из `panel/lib/students.js`: буквы/цифры любого
  алфавита (`\p{L}\p{N}`) + `._-`, без `/` и без ведущей точки. Раньше там
  стояла латиница `[a-zA-Z0-9._-]`, и папка `1С_Enterprise` (кириллическая «С»)
  отдавала 400 `invalid project name` — проект не удалялся в корзину.
  Zip отдаётся с `filename*=UTF-8''…`, чтобы имя архива не превращалось в `_`.
  Ручных шагов нет. Проверка: `cd panel && node -e "import('./lib/students.js')
  .then(m=>console.log(m.isProjectName('1С_x'), m.isProjectName('..')))"` →
  `true false`.
- **Прочие функции панели без отдельной настройки** — сверено с роутами
  `panel/server.js` 2026-11-09: чаты в панели (project-chat
  `/api/project-chat/*` с автокомпактом и stateless user-chat `/api/chat*`;
  оба требуют хостовый `claude` из §1), просмотрщик файлов проекта
  (`panel/lib/explorer.js`, `/api/explore/{tree,file}`), создание пустого
  проекта и загрузка файлов (`/api/projects/empty`, `/api/projects/upload` —
  `multer`, ставится `npm install` из §2), скачивание всего workspace одним zip
  (`/api/workspace/download`), «чат-установщик» портала
  (`/api/vibe-setup/*`: отдаёт zip исходников портала/базы знаний и кладёт
  `panel/vibe-setup-claude.md` как `CLAUDE.md` в проект `_vibe-setup`; файл
  читается **при старте** панели, без него `vibe-panel` не поднимется).
  Аудит диалогов (`/logs.html`, `/api/transcripts*`) пишется в
  `/data/config/transcripts/`, каталог создан в §3. Счётчики расходов шима
  (`/data/config/env/token-usage.json`, `TOKEN_USAGE_FILE`) шим создаёт сам
  при первом запросе; файл не секретный, но лежит в `env/`, поэтому в git
  не попадает.

**Удалено из портала 2026-10-01 (коммит `6aa6247`) — на новом сервере этого
нет и восстанавливать не нужно.** В `CLAUDE.md` эти фичи ещё описаны как
действующие; ориентироваться на код:
- **Рейтинг/дашборд учеников** — `dashboard.html`, `lib/leaderboard.js`,
  `GET /api/leaderboard`, `recordLogin()` удалены. Поля `loginCount`/
  `dailyLogins` в `users-vibe.json` остались мёртвым грузом (§13.3).
- **Публикация приложений учеников** — роуты `/api/projects/:name/publish`,
  `/redeploy`, прокси `/<user>/<project>/*` (HTTP и WS) удалены;
  `lib/publish.js` сокращён до `readSection`/`writeSection`/`containerIp`/
  `appAlive` (последние два нужны `code-slots.js`). Личные проекты admin'а
  выкладываются только через `deploy-service` (§12).
- **Вкладка «VS Code»** в панели (тоггл контейнера, «Топ-3 недавних»).
  Контейнер стартует кнопкой «vscode» в строке проекта или при заходе на
  `/code/<user>/`.

На текущем сервере зарегистрирован один пользователь — admin `krutko77`
(2026-11-09). Учеников нет, но код для них не удалялся: CRUD учеников,
изоляция и слоты работают как описано.
- **Десктопный VS Code по SSH** (`panel/lib/ssh-access.js`). Ключи/host-key
  провижатся лениво при первом клике «💻 Десктоп VS Code» в навбаре — директории
  `/data/config/ssh` и `/data/config/vscode-server` уже созданы в шаге 3,
  больше ничего не нужно (кроме открытого диапазона портов 8400-8499, см.
  предупреждение в §1).
- **Несколько окон под одной учёткой** (`panel/lib/code-slots.js`, слоты
  поверх `code-server`, уже встроенного в образ ученика) — работает сразу,
  доп. процессы поднимаются лениво через `docker exec -d` при второй
  одновременной сессии логина.
- **«База знаний»** (`content/`, роут `/content` в `panel/server.js`) — уже
  в репозитории, статика раздаётся express'ом из коробки.
- **Виджет «Лимиты Claude»** (2026-10-05, только admin) — карточка справа от
  таблицы «Мои проекты»: план подписки (PRO/MAX), шкалы «Сессия (5 ч)» и
  «Неделя — все модели» (+ недельные Sonnet/Opus, если Anthropic их отдаёт),
  время до сброса, цвет по порогам 70%/90%. Это те же данные, что раздел
  «Account & Usage» в расширении Claude Code для VS Code — в контейнерах
  учеников (в т.ч. в десктопном VS Code по SSH) этого раздела **нет и не
  будет**: там claude авторизован через шим (`ANTHROPIC_BASE_URL` + фейковый
  токен), расширение видит «сторонний провайдер», а не вход в claude.ai, и
  прячет блок (условие в коде расширения: `authMethod === "claudeai"`).
  Логинить claude в контейнере ради этого раздела **нельзя** — реальный
  токен окажется у ученика, запросы пойдут мимо шима и аудита.
  Цепочка: `shim/server.js` → `GET /_shim/usage` (ходит в
  `api.anthropic.com/api/oauth/usage` с OAuth-токеном шима, кэш 60 с, при
  ошибке апстрима — последний ответ с `stale:true`; **только с loopback**,
  из vibe-net → 403) → `panel/server.js` → `GET /api/claude-usage`
  (`requireAdmin`) → `app.js` → `refreshClaudeUsage()` (опрос раз в минуту,
  пока открыта вкладка «Проекты», + кнопка ↻). Вёрстка — сетка из 3 колонок
  (`.projects-layout` в `style.css`): таблица по центру, виджет в правом поле;
  на узком экране / при открытом боковом чате container query кладёт виджет
  полосой над таблицей. Отдельных секретов не нужно — используются OAuth-креды
  и прокси шима из §6.1/§6.2. Панель стучится в шим по
  `http://127.0.0.1:8190` (переопределяется env `SHIM_LOCAL_URL` в
  `vibe-panel.env`, если шим на другом порту), поэтому шим должен слушать и
  loopback — штатный `LISTEN_HOST=0.0.0.0` из юнита это покрывает. Проверка
  после установки:
  ```bash
  curl -s http://127.0.0.1:8190/_shim/usage   # JSON с limits[] и subscriptionType
  docker exec vibe-<user> node -e "fetch('http://172.30.0.1:8190/_shim/usage').then(r=>console.log(r.status))"   # 403
  ```
  Если виджет пишет «Не удалось загрузить: upstream 401» — у шима протух/
  невалиден OAuth-токен (см. §6.1), с самим виджетом всё в порядке.
- **Индикатор «Статус Claude»** (2026-10-05, все залогиненные, не только
  admin) — кнопка в навбаре слева от «Claude»: официальный логотип Claude
  (SVG, белая звезда на терракотовом `#D97757`) + цветной кружок справа от
  него — зелёный (всё работает) / жёлтый мигающий (есть проблемы) / красный
  (серьёзный сбой) / голубой (плановое обслуживание); при сбое красится и
  рамка, в `title` — список сбоящих служб. Клик → модалка
  `#modal-claude-status`: «Проверено: <время>», карточка «Claude» (логотип,
  «N служб с проблемой из M», бейдж общего статуса, ссылка «Официальный
  статус ↗»), сначала проблемные службы с подписью статуса, работающие —
  свёрнуто в «Остальные службы (N)», затем «Активный инцидент» с лентой
  апдейтов (время · стадия · текст) и ссылкой «Источник ↗», плановые
  обслуживания. Публичные данные, поэтому видят и ученики — им полезно
  понимать, что «Claude тупит» не у них одних.
  Цепочка: `panel/lib/claude-status.js` → `GET https://status.claude.com/api/v2/summary.json`
  (Atlassian Statuspage; нормализует компоненты/инциденты/обслуживания, кэш
  60 с, при ошибке — последнее известное с `stale:true`) → `panel/server.js`
  → `GET /api/claude-status` (`requireAuth`) → `app.js` →
  `refreshClaudeStatus()` (в `refreshAll()` при входе + раз в 2 мин, пока
  вкладка видима). Разметка чипа и модалки — `index.html`
  (`#claudeStatusBtn`, `#modal-claude-status`), стили — блок `.cs-*` в конце
  `style.css`. SVG логотипа лежит **один раз** — в чипе навбара; модалка
  клонирует его (`csLogoSvg()`), дубля path нет.
  ⚠️ **Сетевая тонкость, проверить на новом сервере:** status.claude.com
  запрашивается **только через `HTTPS_PROXY`** (из `/data/config/env/proxy.env`,
  который подключён к `vibe-panel.service` как EnvironmentFile) — прямые
  запросы с портала запрещены (решение 2026-10-05). Node `fetch` прокси из
  env сам не берёт, поэтому в `claude-status.js` явный `ProxyAgent` +
  `fetch` из `undici` (как в `shim/server.js`; зависимость `undici` в
  `panel/package.json`, ставится `npm ci`). Прокси должен пропускать CONNECT
  к `status.claude.com:443` (до 2026-10-05 прод-прокси отвечал на это 403,
  потом доступ открыли). Секретов, кроме самого прокси, не нужно.
  Выключатель — env `CLAUDE_STATUS_ENABLED`: по умолчанию включено,
  `CLAUDE_STATUS_ENABLED=0` в `/data/config/env/vibe-panel.env` + `systemctl
  restart vibe-panel` выключает. **Без `HTTPS_PROXY` модуль тоже считается
  выключенным** — напрямую не пойдёт. В выключенном состоянии
  `getClaudeStatus()` сразу отдаёт `{disabled:true}`, наружу ни одного
  запроса, чип в навбаре полупрозрачный (`data-ind="off"`), модалка пишет
  «Проверка статуса временно отключена» со ссылкой на status.claude.com,
  фронт статус не опрашивает. Проверка после установки:
  ```bash
  P=$(grep ^HTTPS_PROXY= /data/config/env/proxy.env | cut -d= -f2-)
  curl -s -o /dev/null -w "%{http_code}\n" -x "$P" https://status.claude.com/api/v2/summary.json  # 200 через прокси
  cd /opt/vibe-portal/panel && env HTTPS_PROXY="$P" node -e "import('./lib/claude-status.js').then(m=>m.getClaudeStatus()).then(s=>console.log(s.indicator, s.components.length))"  # none 6
  curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3020/api/claude-status  # 401 без сессии
  ```
  Если в модалке «Не удалось загрузить: status.claude.com 403/fetch failed» —
  прокси не пускает к хосту или недоступен (первая команда выше).
- **Фоновый авто-рефреш OAuth-токена в шиме** (`shim/server.js`,
  2026-10-30). `refreshIfNeeded()` обновляет токен за 10 мин до истечения
  (было 1 мин) и дёргается не только на запросах, но и `setInterval` раз в
  5 мин — токен не протухает в простое (ночью), первый утренний запрос не
  упирается в refresh. Ручных шагов нет — едет с кодом, нужен только
  `systemctl restart anthropic-shim`. Проверка: в журнале примерно раз в
  ~7 ч 50 мин пара строк без ошибок:
  ```bash
  journalctl -u anthropic-shim --since "-1 day" --no-pager | grep -E "refreshing|refresh ok|refresh.*fail"
  curl -s http://127.0.0.1:8190/_shim/health   # ok:true, validForMs > 0
  ```
- **Скиллы Claude из GitHub Anthropic** (2026-11-05, в `.claude/`, к порталу
  не относятся, это инструменты для работы Claude над репо):
  `.claude/skills/frontend-design/` (из `anthropics/skills@ca45fc4`) и
  `.claude/skills/security-review-pr/SKILL.md` (из
  `anthropics/claude-code-security-review@0c6a49f`, перенесён из command в skill и переименован, чтобы не
  конфликтовать со встроенным `/security-review`). Команда сравнивает с
  `origin/HEAD`, а `git clone` этот ref не всегда создаёт — после клона:
  ```bash
  cd /opt/vibe-portal && git remote set-head origin master && git rev-parse origin/HEAD
  ```

Единственное, что в этом списке реально завязано на конкретный сервер (а не
просто «код, который уже едет») — `TIMEWEB_API_TOKEN` для виджетов нагрузки
на CPU и диска, см. §6.3.

## 16. Сверка раннбука с живым сервером (последняя — 2026-11-09)

Что сверялось и чем: юниты (`cmp` репо ↔ `/etc/systemd/system`, §7), nginx
(`cmp` репо ↔ `/etc/nginx/sites-available`, §8), ключи env-файлов в
`/data/config/env/` против `process.env.*` в коде, маунты и лимиты живого
контейнера (`docker inspect`), docker-тома, цепочки `VIBE-FILTER`/
`VIBE-INPUT` (hook на `br-92be0fc90d9e`, DROP на `201.51.4.183` есть),
внешние бинарники, которые зовёт код (`spawn`/`execFile`/`run`), роуты
`panel/server.js`, дата образа `vibe-workspace:dev` (2026-08-11, совпадает с
последним коммитом в `workspace-image/`, пересборка не нужна).

Найденные расхождения внесены в соответствующие разделы:
§1 (хостовый `claude`, версии), §6.2 (`NO_PROXY`), §6.3 (`/api/vps-disk`),
§7 (`--trusted-origins` в `vibe-admin-code`, юнит в репо синхронизирован; состояние keepalive/cleanup), §8 (сервер
фактически на §8b), §9 (docker-тома, эталон контейнера), §12 (pm2/rsync/
php-fpm), §13.3–13.4 (`PATCH`, легаси-поля), §14.1 (статус без публикации),
§15 (удалённые фичи, неописанные функции панели).

`CLAUDE.md` синхронизирован с кодом в тот же день: убраны рейтинг, публикация и
`/api/leaderboard`, дописаны актуальные роуты, сервисы и структура файлов.

Не относится к развёртыванию и сознательно не описано: `scripts/snapshot.sh`
(git-коммит для команды `/end`), каталоги `uroki/` и `docs/superpowers/`
(рабочие заметки), `DEPLOY-INSTRUCTIONS-es-trans_repairs.txt`.
