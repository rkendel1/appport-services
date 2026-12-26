// The application. It asks for durable state by its contract, `org.appport.durable-state`. Nothing here knows which store answers.

/** Counts a visit. Two processes that count at the same moment both count. */
export async function visit(state, page) {
  for (;;) {
    const { record } = await state('state.read', { collection: 'pages', id: page });
    const visits = (record?.value.visits ?? 0) + 1;
    try {
      await state('state.commit', { writes: [{ collection: 'pages', id: page, value: { visits }, when: record ? { version: record.version } : { absent: true } }] }, crypto.randomUUID());
      return visits;
    } catch (error) {
      if (error.details?.reason !== 'VERSION_MISMATCH') throw error;
    }
  }
}
