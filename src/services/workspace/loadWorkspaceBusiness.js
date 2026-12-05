// Only successful empty responses establish that business setup is needed.
export async function loadWorkspaceBusiness(client, userId, requestedBusinessId) {
  const read = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data;
  };
  if (requestedBusinessId) {
    const requested = await read(client.from('business_profiles').select('*')
      .eq('id', requestedBusinessId).eq('user_id', userId).maybeSingle());
    if (requested) return requested;
  }
  const owned = await read(client.from('business_profiles').select('*')
    .eq('user_id', userId).order('business_name', { ascending: true }).limit(1).maybeSingle());
  if (owned) return owned;
  const link = await read(client.from('user_business_link').select('business_id')
    .eq('user_id', userId).eq('role', 'owner').limit(1).maybeSingle());
  if (!link) return null;
  return read(client.from('business_profiles').select('*')
    .eq('id', link.business_id).eq('user_id', userId).maybeSingle());
}
