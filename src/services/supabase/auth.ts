import { supabase } from './client.js'

/** 获取当前登录用户 */
export const getCurrentUser = async () => {
  const { data, error } = await supabase.auth.getUser()
  if (error) throw error
  return data.user
}

/** 发送邮箱验证码（暂时保留） */
export const signInWithEmail = async (email: string) => {
  const { data, error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      shouldCreateUser: false,
    },
  })

  if (error) throw error
  return data
}

/** 使用邮箱验证码登录（暂时保留） */
export const verifyEmailCode = async (email: string, token: string) => {
  const { data, error } = await supabase.auth.verifyOtp({
    email,
    token,
    type: 'email',
  })

  if (error) throw error
  return data
}

/** 在已有登录会话中设置密码 */
export const setAccountPassword = async (password: string) => {
  const { data, error } = await supabase.auth.updateUser({ password })
  if (error) throw error
  return data
}

/** 使用邮箱和密码登录 */
export const signInWithPassword = async (
  email: string,
  password: string,
) => {
  const { data, error } = await supabase.auth.signInWithPassword({
    email,
    password,
  })

  if (error) throw error
  return data
}

/** 退出登录 */
export const signOut = async () => {
  const { error } = await supabase.auth.signOut()
  if (error) throw error
}

/** 监听登录状态变化 */
export const onAuthStateChange = (
  callback: (
    event: string,
    session: Awaited<ReturnType<typeof supabase.auth.getSession>>['data']['session']
  ) => void
) => {
  const { data } = supabase.auth.onAuthStateChange((event, session) => {
    callback(event, session)
  })

  return () => data.subscription.unsubscribe()
}
