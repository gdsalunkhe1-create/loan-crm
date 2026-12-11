import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const DEFAULT_PASSWORD = 'Capital@123'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })

  try {
    const authHeader = req.headers.get('Authorization') || ''
    const jwt = authHeader.replace('Bearer ', '')
    if (!jwt) return json({ error: 'Missing auth' }, 401)

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)

    // Verify the caller's session is real
    const { data: userData, error: userErr } = await admin.auth.getUser(jwt)
    if (userErr || !userData?.user) return json({ error: 'Invalid session' }, 401)

    // Admin: full access. motor_manager: may only create users and reset motor agents' passwords
    // (the profile row itself is restricted to role='motor_agent' by RLS on profiles).
    const { data: profile, error: profileErr } = await admin
      .from('profiles')
      .select('role, org_id')
      .eq('id', userData.user.id)
      .single()

    const role = profileErr ? null : profile?.role
    const isAdmin = role === 'admin'
    const isMotorManager = role === 'motor_manager'
    if (!isAdmin && !isMotorManager) return json({ error: 'Forbidden — admin only' }, 403)

    const body = await req.json().catch(() => ({}))
    const action = body.action

    if (action === 'list') {
      if (!isAdmin) return json({ error: 'Forbidden — admin only' }, 403)
      const { data, error } = await admin.auth.admin.listUsers({ perPage: 1000 })
      if (error) return json({ error: error.message }, 500)
      return json({ users: data.users })
    }

    if (action === 'create') {
      const { email } = body
      if (!email) return json({ error: 'email required' }, 400)
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password: DEFAULT_PASSWORD,
        email_confirm: true,
      })
      if (error) return json({ error: error.message }, 500)
      return json({ user: data.user })
    }

    if (action === 'reset_password') {
      const { userId } = body
      if (!userId) return json({ error: 'userId required' }, 400)
      if (!isAdmin) {
        const { data: target } = await admin.from('profiles').select('role, org_id').eq('id', userId).single()
        if (!target || target.role !== 'motor_agent' || target.org_id !== profile?.org_id) {
          return json({ error: 'Forbidden — motor agents only' }, 403)
        }
      }
      const { data, error } = await admin.auth.admin.updateUserById(userId, {
        password: DEFAULT_PASSWORD,
      })
      if (error) return json({ error: error.message }, 500)
      return json({ user: data.user })
    }

    return json({ error: 'Unknown action' }, 400)
  } catch (e) {
    return json({ error: String(e) }, 500)
  }
})
