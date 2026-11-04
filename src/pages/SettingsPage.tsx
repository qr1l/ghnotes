import { useRef, useState, type FormEvent } from 'react'
import { getRepo } from '../github/api'
import { navigate } from '../router'
import { hasGitHubConnection, loadSettings, saveSettings, type Settings } from '../settings'
import { buildSignature } from '../version'
import { ThemeSwitcher } from '../components/ThemeSwitcher'

type CheckState =
  | { status: 'idle' }
  | { status: 'checking' }
  | { status: 'ok'; message: string; canPush: boolean }
  | { status: 'error'; message: string }

const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new'

export function SettingsPage() {
  const [settings, setSettings] = useState<Settings>(() => loadSettings())
  const [showToken, setShowToken] = useState(false)
  const [saved, setSaved] = useState(false)
  const [check, setCheck] = useState<CheckState>({ status: 'idle' })
  const noToken = !hasGitHubConnection(settings)
  const [helpOpen, setHelpOpen] = useState(noToken)
  const helpRef = useRef<HTMLDetailsElement>(null)

  const update = <K extends keyof Settings>(key: K, value: Settings[K]) => {
    setSettings((prev) => ({ ...prev, [key]: value }))
    setSaved(false)
    setCheck({ status: 'idle' })
  }

  const handleSave = (event: FormEvent) => {
    event.preventDefault()
    setSettings(saveSettings(settings))
    setSaved(true)
  }

  const handleCheck = async () => {
    setCheck({ status: 'checking' })
    try {
      const repo = await getRepo(settings.token, settings.owner, settings.repo)
      const fullName = repo.full_name || `${settings.owner}/${settings.repo}`
      setCheck({
        status: 'ok',
        message: `Подключено: ${fullName} (${settings.branch})`,
        canPush: repo.permissions?.push !== false
      })
    } catch (error) {
      setCheck({
        status: 'error',
        message: error instanceof Error ? error.message : 'Неизвестная ошибка'
      })
    }
  }

  const showHelp = () => {
    setHelpOpen(true)
    window.requestAnimationFrame(() => {
      helpRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
  }

  const repository = `${settings.owner}/${settings.repo}`

  return (
    <div className="page settings-page">
      <header className="topbar">
        <button type="button" className="button button-secondary" onClick={() => navigate('/')}>
          ← Назад
        </button>
        <div className="topbar-heading">
          <span className="eyebrow">приложение</span>
          <h1>Настройки</h1>
        </div>
        <ThemeSwitcher />
      </header>

      <main className="page-body">
        <div className="settings-body">
          {noToken && (
            <div className="callout">
              <span className="eyebrow">синхронизация выключена</span>
              <h2 className="callout-title">Конспекты пока живут только в этом браузере</h2>
              <p className="callout-text">
                Вставьте токен GitHub — конспекты начнут сохраняться в приватный репозиторий
                {' '}<code className="inline-code">{repository}</code> и откроются с других устройств.
                Без токена холст тоже работает, но всё останется локально.
              </p>
              <div className="help-actions">
                <button type="button" className="button" onClick={showHelp}>
                  Как получить токен
                </button>
                <a className="button button-secondary" href={TOKEN_PAGE} target="_blank" rel="noreferrer noopener">
                  Открыть GitHub
                </a>
              </div>
            </div>
          )}

          <form className="form" onSubmit={handleSave}>
            <label className="field">
              <span>Токен GitHub</span>
              <span className="token-row">
                <input
                  type={showToken ? 'text' : 'password'}
                  value={settings.token}
                  onChange={(event) => update('token', event.target.value)}
                  placeholder="github_pat_…"
                  autoComplete="off"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="button button-secondary"
                  onClick={() => setShowToken((value) => !value)}
                >
                  {showToken ? 'Скрыть' : 'Показать'}
                </button>
              </span>
              <span className="field-hint">
                Fine-grained personal access token с правом Contents: read and write. Хранится только в этом
                браузере и отправляется только на api.github.com.
              </span>
            </label>

            <label className="field">
              <span>Владелец</span>
              <input
                type="text"
                value={settings.owner}
                onChange={(event) => update('owner', event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="field-hint">
                Ваш логин на GitHub или организация, которой принадлежит репозиторий.
              </span>
            </label>

            <label className="field">
              <span>Репозиторий</span>
              <input
                type="text"
                value={settings.repo}
                onChange={(event) => update('repo', event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="field-hint">
                Отдельный репозиторий для данных. Если его ещё нет, создайте приватный
                {' '}<code className="inline-code">{settings.repo}</code> — токену нужен доступ только к нему.
              </span>
            </label>

            <label className="field">
              <span>Ветка</span>
              <input
                type="text"
                value={settings.branch}
                onChange={(event) => update('branch', event.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <span className="field-hint">Обычно main.</span>
            </label>

            <div className="actions">
              <button type="submit" className="button">
                Сохранить
              </button>
              <button
                type="button"
                className="button button-secondary"
                onClick={handleCheck}
                disabled={noToken || check.status === 'checking'}
              >
                {check.status === 'checking' ? 'Проверяем…' : 'Проверить подключение'}
              </button>
            </div>
          </form>

          {saved && <p className="status-ok result-line">Настройки сохранены.</p>}

          {check.status === 'ok' && (
            <div className="check-result">
              <p className="status-ok result-line">{check.message}</p>
              {!check.canPush && (
                <p className="status-warning result-line">
                  У токена нет права записи (Contents: read only). Синхронизация будет недоступна.
                </p>
              )}
            </div>
          )}
          {check.status === 'error' && <p className="status-error result-line">{check.message}</p>}

          <details
            className="help"
            ref={helpRef}
            open={helpOpen}
            onToggle={(event) => setHelpOpen(event.currentTarget.open)}
          >
            <summary>Как получить токен</summary>
            <div className="help-body">
              <ol className="steps">
                <li>
                  Откройте GitHub → аватар в правом верхнем углу → <b>Settings</b> → <b>Developer settings</b> →
                  {' '}<b>Personal access tokens</b> → <b>Fine-grained tokens</b>.
                </li>
                <li>
                  Нажмите <b>Generate new token</b>. Название — например,
                  {' '}<code className="inline-code">ghnotes</code>, срок действия — на ваш выбор.
                </li>
                <li>
                  В блоке <b>Repository access</b> выберите <b>Only select repositories</b> и укажите
                  {' '}<code className="inline-code">{repository}</code>.
                </li>
                <li>
                  В <b>Permissions → Repository permissions</b> найдите <b>Contents</b> и поставьте
                  {' '}<b>Read and write</b>. Больше никаких прав не нужно.
                </li>
                <li>
                  Нажмите <b>Generate token</b>, скопируйте строку вида
                  {' '}<code className="inline-code">github_pat_…</code> и вставьте её в поле «Токен GitHub» выше.
                  Затем «Сохранить» и «Проверить подключение».
                </li>
              </ol>
              <p className="help-note">
                Токен показывается один раз: после закрытия страницы GitHub его не увидеть, придётся создать
                новый. Если репозитория ещё нет, создайте приватный
                {' '}<code className="inline-code">{settings.repo}</code> с веткой по умолчанию — файлы приложение
                создаст само.
              </p>
              <div className="help-actions">
                <a className="button" href={TOKEN_PAGE} target="_blank" rel="noreferrer noopener">
                  Создать токен на GitHub
                </a>
                <a
                  className="button button-secondary"
                  href={`https://github.com/${settings.owner}/${settings.repo}`}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Открыть репозиторий
                </a>
              </div>
            </div>
          </details>
        </div>
      </main>

      <footer className="version-footer">{buildSignature()}</footer>
    </div>
  )
}
