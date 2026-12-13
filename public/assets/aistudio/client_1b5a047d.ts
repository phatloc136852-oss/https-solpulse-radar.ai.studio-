import { createClient, SupabaseClient } from '@supabase/supabase-js';

// QUAN TRỌNG: SUPABASE_SERVICE_ROLE_KEY bypass toàn bộ RLS.
// Biến này CHỈ được đọc ở backend (process.env), KHÔNG BAO GIỜ
// được gửi xuống frontend hoặc serialize vào payload WebSocket.
const url = process.env.SUPABASE_URL;
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceRoleKey) {
  throw new Error(
    'Thiếu SUPABASE_URL hoặc SUPABASE_SERVICE_ROLE_KEY trong .env — xem .env.example'
  );
}

export const supabase: SupabaseClient = createClient(url, serviceRoleKey, {
  auth: { persistSession: false },
});
