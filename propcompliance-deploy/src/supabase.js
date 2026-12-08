import { createClient } from '@supabase/supabase-js'

// Normal (production) builds use the production project, exactly as before.
// A staging build (VITE_APP_ENV=staging) uses ONLY VITE_SUPABASE_URL / VITE_SUPABASE_KEY;
// the production address isn't even included in a staging build, and it refuses to start without them.
const IS_STAGING = import.meta.env.VITE_APP_ENV === 'staging'

function settings() {
  if (IS_STAGING) {
    const url = import.meta.env.VITE_SUPABASE_URL, key = import.meta.env.VITE_SUPABASE_KEY
    if (!url || !key) throw new Error('Staging build is missing its Supabase settings; refusing to start.')
    return [url, key]
  }
  return ['https://rptmjcvjmfzxndvroooy.supabase.co', 'sb_publishable_9q9UiJGhvgzyb3-79PW_PA_LKz_ULwj']
}

const [SUPABASE_URL, SUPABASE_KEY] = settings()
export const supabase = createClient(SUPABASE_URL, SUPABASE_KEY)
