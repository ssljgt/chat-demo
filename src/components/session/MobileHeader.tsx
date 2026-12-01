import { IconMenuOutline20, IconNewChatOutline20, IconRefreshOutline16 } from '../base/icons.js'
import { useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { newChat, refreshActiveCloudSession } from '../../services/chat/store.js'
import { showToast } from '../base/toastState.js'
import { IconButton } from '../base/IconButton.js'
import { openMobileSider } from '../sider/mobileSiderState.js'
import styles from './MobileHeader.module.css'

/** 移动端顶栏：左侧菜单打开侧边栏；会话页再显示标题与开启新对话 */
export const MobileHeader = ({ title }: { title?: string }) => {
  const t = useTranslate()
  const [refreshing, setRefreshing] = useState(false)

  const handleRefresh = async () => {
    if (refreshing) return

    setRefreshing(true)
    try {
      await refreshActiveCloudSession()
      showToast('会话已同步')
    } catch (error) {
      showToast(
        error instanceof Error
          ? `同步失败：${error.message}`
          : '同步失败，请稍后重试',
      )
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <div className={styles.header}>
      <IconButton
        size="xl"
        tone="primary"
        icon={<IconMenuOutline20 />}
        aria-label={t('expandSiderbarButton')}
        onClick={openMobileSider}
      />
      {title === undefined ? null : (
        <>
          <div className={styles.title}>{title}</div>
          <IconButton
            size="xl"
            tone="primary"
            icon={<IconRefreshOutline16 />}
            tooltip="同步会话"
            disabled={refreshing}
            className={refreshing ? styles.refreshing : undefined}
            onClick={() => void handleRefresh()}
          />
          <IconButton
            size="xl"
            tone="primary"
            icon={<IconNewChatOutline20 />}
            aria-label={t('newChat')}
            onClick={newChat}
          />
        </>
      )}
    </div>
  )
}
