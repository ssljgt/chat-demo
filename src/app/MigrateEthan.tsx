
import { useEffect, useState } from 'react'
import { supabase } from '../services/supabase/client.js'
import { migrateEthanArchive } from '../services/supabase/migrateEthan.js'
import { refreshCloudSession } from '../services/chat/store.js'

export const MigrateEthan = () => {
  const [file, setFile] = useState<File | null>(null)
  const [userEmail, setUserEmail] = useState('')
  const [authLoading, setAuthLoading] = useState(true)
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState('等待选择 ZIP 文件')
  const [error, setError] = useState('')
  const [result, setResult] = useState('')

  useEffect(() => {
    void supabase.auth.getUser().then(({ data, error }) => {
      setUserEmail(error ? '' : data.user?.email ?? '')
      setAuthLoading(false)
    })
  }, [])

  const startMigration = async () => {
    if (!file || running) return

    setRunning(true)
    setError('')
    setResult('')
    setProgress('开始迁移……')

    try {
      const migrated = await migrateEthanArchive(file, setProgress)

      setProgress('云端迁移完成，正在刷新本地会话……')

      try {
      await refreshCloudSession('15b73f7b-c728-4cc2-bf2a-eee4293a86e8')
        

        setResult(
          `迁移及刷新完成！消息：${migrated.messageCount} 条；上传图片附件：${migrated.attachmentCount} 个。`,
        )
        setProgress('全部完成')
      } catch (refreshError) {
        setResult(
          `云端迁移已成功！消息：${migrated.messageCount} 条；上传图片附件：${migrated.attachmentCount} 个。`,
        )
        setError(
          `但本地会话刷新失败：${refreshError instanceof Error ? refreshError.message : String(refreshError)}`,
        )
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRunning(false)
    }
  }

  const refreshOnly = async () => {
    if (running) return

    setRunning(true)
    setError('')
    setResult('')
    setProgress('正在从云端刷新 Ethan 会话……')

    try {
      await refreshCloudSession('15b73f7b-c728-4cc2-bf2a-eee4293a86e8')
      setResult('本地会话刷新成功！')
      setProgress('刷新完成')
    } catch (err) {
      setError(
        `本地会话刷新失败：${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      setRunning(false)
    }
  }

  return (
    <main style={{
      maxWidth: 680,
      margin: '60px auto',
      padding: 24,
      fontFamily: 'system-ui, sans-serif',
      color: '#222',
    }}>
      <h1>Ethan 聊天记录迁移</h1>
      <p>将导出的 ZIP 文件迁移到当前 Supabase 云端账号。</p>

      <p>
        云端账号：
        {authLoading ? '正在确认登录状态……' : userEmail || '未登录'}
      </p>

      <div style={{
        marginTop: 24,
        padding: 20,
        border: '1px solid #ddd',
        borderRadius: 10,
      }}>
        <label>
          选择 DeepSeek 导出 ZIP：
          <input
            type="file"
            accept=".zip,application/zip"
            disabled={running}
            onChange={(event) => {
              setFile(event.target.files?.[0] ?? null)
              setError('')
              setResult('')
            }}
            style={{ display: 'block', marginTop: 14 }}
          />
        </label>

        {file ? (
          <p>已选择：{file.name}（{(file.size / 1024 / 1024).toFixed(1)} MB）</p>
        ) : null}

        <button
          type="button"
          disabled={running || authLoading || !userEmail}
          onClick={() => void refreshOnly()}
          style={{
            marginTop: 18,
            marginRight: 12,
            padding: '10px 22px',
            border: '1px solid #222',
            borderRadius: 7,
            background: '#fff',
            color: '#222',
            cursor: 'pointer',
          }}
        >
          {running ? '正在处理……' : '只刷新本地会话'}
        </button>

        <button
          type="button"
          disabled={!file || running || authLoading || !userEmail}
          onClick={() => void startMigration()}
          style={{
            marginTop: 18,
            padding: '10px 22px',
            border: 0,
            borderRadius: 7,
            background: '#222',
            color: '#fff',
            cursor: 'pointer',
            opacity: !file || running || authLoading || !userEmail ? 0.5 : 1,
          }}
        >
          {running ? '正在迁移……' : '开始迁移 Ethan'}
        </button>
      </div>

      <section
        aria-live="polite"
        style={{
          marginTop: 24,
          padding: 16,
          background: '#f5f5f5',
          borderRadius: 8,
          overflowWrap: 'anywhere',
        }}
      >
        <strong>迁移进度</strong>
        <p>{progress}</p>
        {result ? <p style={{ color: 'green' }}>{result}</p> : null}
        {error ? <p style={{ color: '#c62828' }}>迁移失败：{error}</p> : null}
      </section>

      <p style={{ marginTop: 28 }}>
        <a href="./">返回聊天页面</a>
      </p>
    </main>
  )
}
