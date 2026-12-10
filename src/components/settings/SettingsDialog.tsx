
import clsx from 'clsx'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  IconDarkOutline16,
  IconDataOutline16,
  IconDownloadOutline16,
  IconFollowsystemOutline16,
  IconLightOutline16,
  IconSettingsOutline16,
  IconUploadOutline14,
} from '../base/icons.js'
import {
  BackupError,
  clearHistory,
  exportHistory,
  importHistory,
} from '../../services/chat/backup.js'
import { useIsMobile } from '../../app/viewport.js'
import { useChatStore, backfillLocalSessions } from '../../services/chat/store.js'
import { useCloudSyncStatus } from '../../services/supabase/syncStatus.js'
import { regionCodes, getRegionName, provinces } from '../../services/location.js'
import {
  isChineseBrowser,
  setLocale,
  setLocation,
  setThemePreference,
  setTtsVoice,
  useSettings,
  type ThemePreference,
} from '../../services/settings.js'
import { useTranslate, type TranslationKey, type TranslationMessage } from '../../i18n/index.js'
import { Button } from '../base/Button.js'
import { Modal } from '../base/Modal.js'
import { Select } from '../base/Select.js'
import { showToast } from '../base/toastState.js'
import { copyText } from '../../utils/clipboard.js'
import { ApiKeyConfirm, ApiKeyField, useApiKeyEditor } from './ApiKeyField.js'
import { closeSettings, useSettingsDialog, type SettingsSection } from './settingsDialogState.js'
import styles from './Settings.module.css'

/** 云端账户：邮箱密码登录 */
const CloudAccountSetting = () => {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState('')
  const [currentEmail, setCurrentEmail] = useState<string | null>(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let active = true
    let unsubscribe: (() => void) | undefined

    const setupAuthListener = async () => {
      try {
        const { onAuthStateChange } = await import('../../services/supabase/auth.js')

        if (!active) return

        unsubscribe = onAuthStateChange((event, session) => {
  if (!active) return

  setCurrentEmail(session?.user?.email ?? null)
  setChecking(false)

  if (event === 'SIGNED_IN' && session) {
    void import('../../services/chat/store.js')
      .then(({ refreshCloudSessions }) => refreshCloudSessions())
      .catch((error) => {
        console.error('Refresh cloud sessions failed:', error)
      })
  }
})
      } catch {
        if (active) {
          setCurrentEmail(null)
          setChecking(false)
        }
      }
    }

    void setupAuthListener()

    return () => {
      active = false
      unsubscribe?.()
    }
  }, [])

  /** 使用邮箱和密码登录 */
  const handleSignIn = async () => {
    const value = email.trim()

    if (!value || !password) {
      setMessage('请输入邮箱和密码')
      return
    }

    setLoading(true)
    setMessage('')

    try {
      const { signInWithPassword } = await import('../../services/supabase/auth.js')
      await signInWithPassword(value, password)
      setCurrentEmail(value)
      setPassword('')
      setMessage('登录成功')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '登录失败，请检查邮箱和密码')
    } finally {
      setLoading(false)
    }
  }

  /** 在当前已登录账户中设置密码 */
  const handleSetPassword = async () => {
    if (!password) {
      setMessage('请输入要设置的密码')
      return
    }

    if (password.length < 6) {
      setMessage('密码至少需要 6 个字符')
      return
    }

    setLoading(true)
    setMessage('')

    try {
      const { setAccountPassword } = await import('../../services/supabase/auth.js')
      await setAccountPassword(password)
      setPassword('')
      setMessage('密码设置成功，现在可以在主屏幕 App 中使用邮箱和密码登录')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '密码设置失败，请重试')
    } finally {
      setLoading(false)
    }
  }

  /** 退出登录 */
  const handleSignOut = async () => {
    setLoading(true)
    setMessage('')

    try {
      const { signOut } = await import('../../services/supabase/auth.js')
      await signOut()
      setCurrentEmail(null)
      setPassword('')
      setMessage('已退出登录')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '退出失败，请重试')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className={styles.cell}>
      <div className={styles.label}>云端账户</div>

      {checking ? (
        <div className={styles.description}>正在检查登录状态…</div>
      ) : currentEmail ? (
        <>
          <div className={styles.apiKeyInput}>
            <span>{currentEmail}</span>
            <span className={styles.divider} />
            <button
              type="button"
              className={styles.confirm}
              disabled={loading}
              onClick={() => void handleSignOut()}
            >
              {loading ? '处理中…' : '退出登录'}
            </button>
          </div>

          <div className={styles.apiKeyInput}>
            <input
              type="password"
              placeholder="设置新密码（至少 6 个字符）"
              autoComplete="new-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={loading}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void handleSetPassword()
              }}
            />
            <span className={styles.divider} />
            <button
              type="button"
              className={styles.confirm}
              disabled={loading}
              onClick={() => void handleSetPassword()}
            >
              {loading ? '处理中…' : '设置密码'}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className={styles.apiKeyInput}>
            <input
              type="email"
              placeholder="输入邮箱地址"
              autoComplete="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={loading}
            />
          </div>

          <div className={styles.apiKeyInput}>
            <input
              type="password"
              placeholder="输入账户密码"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={loading}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void handleSignIn()
              }}
            />
            <span className={styles.divider} />
            <button
              type="button"
              className={styles.confirm}
              disabled={loading}
              onClick={() => void handleSignIn()}
            >
              {loading ? '登录中…' : '登录'}
            </button>
          </div>
        </>
      )}

      {message ? <div className={styles.description}>{message}</div> : null}
    </div>
  )
}

/**
 * 云端同步：展示补传进度、登录状态与各类计数，并提供手动触发和「复制诊断」。
 * 手机上开不了控制台，排障只能靠这里的文字，所以把关键数字直接显示出来。
 */
const CloudSyncSetting = () => {
  const t = useTranslate()
  const status = useCloudSyncStatus()
  const running = status.phase === 'running'

  const signInText =
    status.signIn === 'signed-in'
      ? t('cloudSyncSignedIn', { email: status.email || '-' })
      : status.signIn === 'offline'
        ? t('cloudSyncOffline')
        : status.signIn === 'signed-out'
          ? t('cloudSyncSignedOut')
          : t('cloudSyncChecking')

  const summary = running
    ? status.sessionTotal > 0
      ? t('cloudSyncRunningMessages', {
          uploaded: status.sessionUploaded,
          total: status.sessionTotal,
          done: status.completed,
          all: status.total,
        })
      : t('cloudSyncRunning', { done: status.completed, total: status.total })
    : status.phase === 'error'
      ? t('cloudSyncFailed', { message: status.error })
      : status.signIn === 'signed-out'
        ? t('cloudSyncSignInRequired')
        : status.remaining > 0
          ? t('cloudSyncRetry', { count: status.remaining })
          : status.phase === 'done' && status.uploaded > 0
            ? t('cloudSyncDone', { count: status.uploaded })
            : status.phase === 'done'
              ? t('cloudSyncUpToDate')
              : t('cloudSyncDescription')

  const diagnostics = [
    'chat-demo 同步诊断',
    `时间：${new Date().toISOString()}`,
    `登录：${signInText}`,
    `本地会话：${status.localSessions}`,
    `待传消息：${status.pendingMessages}`,
    `云端会话：${status.cloudSessions}`,
    `本次上传：${status.uploaded} 条，剩余：${status.remaining} 条`,
    `阶段：${status.phase}`,
    `错误：${status.error || '无'}`,
    `地址：${window.location.href}`,
    `UA：${navigator.userAgent}`,
  ].join('\n')

  return (
    <div className={clsx(styles.cell, styles.row)}>
      <div className={styles.text}>
        <div className={styles.label}>{t('cloudSyncLabel')}</div>
        <div className={status.phase === 'error' ? styles.error : styles.description}>{summary}</div>
        <div className={styles.syncDetail}>
          {signInText} ·{' '}
          {t('cloudSyncCounts', {
            local: status.localSessions,
            pending: status.pendingMessages,
            cloud: status.cloudSessions,
          })}
        </div>
      </div>
      <div className={styles.syncActions}>
        <Button
          variant="outlined"
          size="s"
          className={styles.cellButton}
          disabled={running}
          onClick={() => {
            void backfillLocalSessions()
          }}
        >
          {t('cloudSyncNow')}
        </Button>
        <Button
          variant="outlined"
          size="s"
          className={styles.cellButton}
          onClick={() => {
            void copyText(diagnostics).then((copied) => {
              showToast({ key: copied ? 'cloudSyncCopied' : 'cloudSyncCopyFailed' })
            })
          }}
        >
          {t('cloudSyncCopy')}
        </Button>
      </div>
    </div>
  )
}

/**
 * 设置弹窗：分「通用设置」（主题、语言、朗读音色、位置）与「数据管理」（API Key、导入、导出、删除）。
 * 桌面端为居中弹窗、左侧导航；移动端为底部弹层、导航横排在内容上方
 */

export const SettingsDialog = () => {
  const open = useSettingsDialog((state) => state.open)
  return open ? <SettingsContent /> : null
}

const sections: { value: SettingsSection; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'general',
    label: 'settingDialogAsideGeneralOptionLabel',
    icon: <IconSettingsOutline16 />,
  },
  { value: 'data', label: 'settingDialogAsideDataOptionLabel', icon: <IconDataOutline16 /> },
]

const SettingsContent = () => {
  const t = useTranslate()
  const isMobile = useIsMobile()
  // 打开时按调用方指定的分组选中，之后在弹窗内切换
  const [section, setSection] = useState(() => useSettingsDialog.getState().section)
  // 切换分组不丢失正在输入的 API Key 与导入状态
  const apiKeyEditor = useApiKeyEditor()
  const historyImport = useHistoryImport()
  const historyDelete = useHistoryDelete()
  const replacingHistory = useChatStore((state) => state.importingHistory)
  const historyBusy = historyImport.busy || historyDelete.busy || replacingHistory
  return (
    <>
      <Modal
        title={t('settings')}
        closable
        className={styles.dialog}
        mainClassName={styles.dialogMain}
        onClose={() => {
          if (!historyDelete.busy) {
            closeSettings()
          }
        }}
      >
        <div role="tablist" className={styles.navigation}>
          {sections.map((item) => (
            <button
              key={item.value}
              type="button"
              role="tab"
              aria-selected={section === item.value}
              className={clsx(styles.navItem, section === item.value && styles.navItemActive)}
              onClick={() => setSection(item.value)}
            >
              {item.icon}
              {t(item.label)}
            </button>
          ))}
        </div>
        <div role="tabpanel" className={styles.content}>
          {section === 'general' ? (
            <>
              <ThemeSetting />
              <LocaleSetting />
              <TtsVoiceSetting />
              <LocationSetting />
            </>
          ) : (
            <>
              <CloudAccountSetting />
              <CloudSyncSetting />
              <ApiKeyField editor={apiKeyEditor} />
              <ImportHistory historyImport={historyImport} disabled={historyBusy} />
              <ExportHistory disabled={historyBusy} />
              <SettingCell
                label={t('deleteAllSessions')}
                status={null}
                action={
                  <Button
                    variant="dangerOutlined"
                    size="m"
                    className={styles.cellButton}
                    disabled={historyBusy}
                    onClick={historyDelete.open}
                  >
                    {t('delete')}
                  </Button>
                }
              />
              {isMobile ? <ApiKeyConfirm editor={apiKeyEditor} /> : null}
            </>
          )}
        </div>
      </Modal>
      {historyImport.file ? <ImportConfirm historyImport={historyImport} /> : null}
      {historyDelete.opened ? <DeleteAllConfirm historyDelete={historyDelete} /> : null}
    </>
  )
}

/** 删除确认保留在设置之上；失败可重试，成功只关闭确认弹窗。 */
const DeleteAllConfirm = ({
  historyDelete,
}: {
  historyDelete: ReturnType<typeof useHistoryDelete>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('deleteAllSessionsModalTitle')}
      className={styles.deleteConfirm}
      onClose={historyDelete.cancel}
      footer={
        <div className={styles.deleteActions} aria-busy={historyDelete.busy}>
          <Button
            variant="outlined"
            autoFocus
            disabled={historyDelete.busy}
            onClick={historyDelete.cancel}
          >
            {t('cancel')}
          </Button>
          <Button
            variant="danger"
            disabled={historyDelete.busy}
            onClick={() => void historyDelete.confirm()}
          >
            {t(historyDelete.busy ? 'historyDeleting' : 'deleteAllSessions')}
          </Button>
        </div>
      }
    >
      {t('deleteAllSessionsModalDescription')}
    </Modal>
  )
}

const useHistoryDelete = () => {
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const deleting = useRef(false)

  const confirm = async () => {
    if (deleting.current) {
      return
    }
    deleting.current = true
    setBusy(true)
    try {
      await clearHistory()
      setOpened(false)
      showToast({ key: 'historyDeleted' })
    } catch {
      showToast({ key: 'historyDeleteFailed', type: 'error' })
    } finally {
      deleting.current = false
      setBusy(false)
    }
  }

  return {
    opened,
    busy,
    open: () => setOpened(true),
    cancel: () => {
      if (!deleting.current) {
        setOpened(false)
      }
    },
    confirm,
  }
}

const LocationSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  const location = useSettings((state) => state.location)
  const province =
    location?.region === 'CN'
      ? provinces.find((item) => item.code === location.province)
      : undefined

  return (
    <SettingCell
      label={t('settingsLocation')}
      status={null}
      className={styles.locationCell}
      action={
        <div className={styles.locationSelectors}>
          {isChineseBrowser() ? (
            <>
              <Select
                ariaLabel={t('settingsLocationProvince')}
                className={styles.provinceSelect}
                value={province?.code ?? ''}
                placeholder={t('settingsLocationProvince')}
                options={provinces.map((item) => ({ value: item.code, label: item.name }))}
                onChange={(value) => {
                  if (value !== province?.code) {
                    setLocation({ region: 'CN', province: value })
                  }
                }}
              />
              <Select
                ariaLabel={t('settingsLocationCity')}
                className={styles.citySelect}
                value={province ? (location?.city ?? '') : ''}
                disabled={!province?.cities.length}
                placeholder={t('settingsLocationCity')}
                options={
                  province?.cities.map((item) => ({ value: item.code, label: item.name })) ?? []
                }
                onChange={(value) => {
                  if (province) {
                    setLocation({ region: 'CN', province: province.code, city: value })
                  }
                }}
              />
            </>
          ) : (
            <Select
              ariaLabel={t('settingsLocationRegion')}
              className={styles.regionSelect}
              value={location?.region ?? ''}
              placeholder={t('settingsLocationRegion')}
              options={regionCodes
                .map((code) => ({ value: code, label: getRegionName(code, locale) }))
                .sort((a, b) => a.label.localeCompare(b.label, locale))}
              onChange={(value) => setLocation({ region: value })}
            />
          )}
        </div>
      }
    />
  )
}

const LocaleSetting = () => {
  const t = useTranslate()
  const locale = useSettings((state) => state.locale)
  return (
    <SettingCell
      label={t('settingsLocalePreference')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsLocalePreference')}
          value={locale}
          options={[
            { value: 'zh-CN', label: t('settingsLocaleZhCN'), lang: 'zh-CN' },
            { value: 'en-US', label: t('settingsLocaleEnUS'), lang: 'en' },
          ]}
          onChange={setLocale}
        />
      }
    />
  )
}

/** 朗读音色：stella（海星，女声）/ tide（暗潮，男声） */
const TtsVoiceSetting = () => {
  const t = useTranslate()
  const ttsVoice = useSettings((state) => state.ttsVoice)
  return (
    <SettingCell
      label={t('settingsTtsVoice')}
      status={null}
      action={
        <Select
          ariaLabel={t('settingsTtsVoice')}
          value={ttsVoice}
          options={[
            { value: 'stella', label: t('settingsTtsVoiceStella') },
            { value: 'tide', label: t('settingsTtsVoiceTide') },
          ]}
          onChange={setTtsVoice}
        />
      }
    />
  )
}

/** 覆盖导入的二次确认，叠在设置弹窗上 */
const ImportConfirm = ({
  historyImport,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
}) => {
  const t = useTranslate()
  return (
    <Modal
      title={t('historyImportConfirmTitle')}
      className={styles.importConfirm}
      onClose={historyImport.cancel}
      footer={
        <>
          <Button variant="outlined" size="m" autoFocus onClick={historyImport.cancel}>
            {t('cancel')}
          </Button>
          <Button variant="dangerOutlined" size="m" onClick={() => void historyImport.confirm()}>
            {t('historyImportConfirm')}
          </Button>
        </>
      }
    >
      <div className={styles.importConfirmText}>{t('historyImportConfirmDescription')}</div>
    </Modal>
  )
}

const themeOptions: { value: ThemePreference; label: TranslationKey; icon: ReactNode }[] = [
  {
    value: 'light',
    label: 'avatarMenuSettingsDialogThemeSelectLightOption',
    icon: <IconLightOutline16 />,
  },
  {
    value: 'dark',
    label: 'avatarMenuSettingsDialogThemeSelectDarkOption',
    icon: <IconDarkOutline16 />,
  },
  {
    value: 'system',
    label: 'avatarMenuSettingsDialogThemeSelectSystemOption',
    icon: <IconFollowsystemOutline16 />,
  },
]

/**
 * 主题项：标题下方浅色 / 深色 / 跟随系统三个选块。
 * 与下方语言选项连续排列。
 */
const ThemeSetting = () => {
  const t = useTranslate()
  const themePreference = useSettings((state) => state.themePreference)
  const label = t('avatarMenuSettingsDialogThemeItemLabel')
  return (
    <div className={styles.theme}>
      {label}
      <div role="radiogroup" aria-label={label} className={styles.themeOptions}>
        {themeOptions.map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={themePreference === option.value}
            className={clsx(
              styles.themeOption,
              themePreference === option.value && styles.themeOptionSelected
            )}
            onClick={() => setThemePreference(option.value)}
          >
            {option.icon}
            {t(option.label)}
          </button>
        ))}
      </div>
    </div>
  )
}

/** `reason` 为失败原因的文案 key，展示时按当前语言翻译后填入 `message` 参数。 */
type Status = (TranslationMessage & { error?: boolean; reason?: TranslationKey }) | null

/** 导出失败附带原因：预期的错误用对应文案作原因，其他错误用错误信息。 */
const errorStatus = (key: TranslationKey, error: unknown): Status => ({
  key,
  ...(error instanceof BackupError
    ? { reason: error.key }
    : { params: { message: error instanceof Error ? error.message : String(error) } }),
  error: true,
})

const SettingCell = ({
  label,
  description,
  status,
  action,
  className,
}: {
  label: string
  description?: string
  status: Status
  action: ReactNode
  className?: string
}) => {
  const t = useTranslate()
  return (
    <div className={clsx(styles.cell, styles.row, className)}>
      <div className={styles.text}>
        <div className={styles.label}>{label}</div>
        {status || description ? (
          <div className={clsx(styles.description, status?.error && styles.error)}>
            {status
              ? t(status.key, status.reason ? { message: t(status.reason) } : status.params)
              : description}
          </div>
        ) : null}
      </div>
      {action}
    </div>
  )
}

/** 选文件后先提示覆盖；确认后才检查文件并执行导入，任何错误都提示导入失败。 */
const useHistoryImport = () => {
  const [file, setFile] = useState<File | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)
  const importing = useRef(false)

  const confirm = async () => {
    if (!file || importing.current) {
      return
    }
    importing.current = true
    setFile(null)
    setBusy(true)
    setStatus(null)
    try {
      const count = await importHistory(file)
      setStatus({ key: count === 1 ? 'historyImportedOne' : 'historyImported', params: { count } })
    } catch {
      setStatus({ key: 'historyImportFailed', error: true })
    } finally {
      importing.current = false
      setBusy(false)
    }
  }

  return { file, busy, status, select: setFile, cancel: () => setFile(null), confirm }
}

/** 导入 = 覆盖：用选中文件替换本地全部会话与附件。 */
const ImportHistory = ({
  historyImport,
  disabled,
}: {
  historyImport: ReturnType<typeof useHistoryImport>
  disabled: boolean
}) => {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)

  return (
    <SettingCell
      label={t('historyImport')}
      description={t('historyImportDescription')}
      status={historyImport.status}
      action={
        <>
          <Button
            variant="outlined"
            size="m"
            className={clsx(styles.cellButton, styles.uploadButton)}
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
          >
            <IconUploadOutline14 />
            {t('upload')}
          </Button>
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip,application/x-zip-compressed"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) {
                historyImport.select(file)
              }
            }}
          />
        </>
      }
    />
  )
}

/** 将全部会话及图片导出为 ZIP 文件并下载 */
const ExportHistory = ({ disabled }: { disabled: boolean }) => {
  const t = useTranslate()
  const empty = useChatStore((state) => state.sessions.length === 0)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState<Status>(null)

  const onExport = async () => {
    setBusy(true)
    setStatus(null)
    try {
      const { name, blob } = await exportHistory()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (error) {
      setStatus(errorStatus('historyExportFailed', error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <SettingCell
      label={t('exportAllLabel')}
      description={t('historyExportDescription')}
      status={status}
      action={
        <Button
          variant="outlined"
          size="m"
          className={styles.cellButton}
          disabled={disabled || busy || empty}
          onClick={() => void onExport()}
        >
          <IconDownloadOutline16 />
          {t('exportAllDownload')}
        </Button>
      }
    />
  )
}
