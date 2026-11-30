'use client';

// AI COO — the chat lives in components/ai/coo-chat.tsx; this page only hands it
// the live lead count for the header.
import { useMemo } from 'react';
import { useApp } from '@/components/shared/app-provider';
import { CooChat } from '@/components/ai/coo-chat';

export default function AIPage() {
  const { leads } = useApp();
  const liveBadge = useMemo(() => `${leads.length.toLocaleString()} leads live`, [leads.length]);
  return <CooChat liveBadge={liveBadge} />;
}
