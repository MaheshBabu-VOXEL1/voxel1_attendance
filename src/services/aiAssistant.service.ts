import { supabase } from './supabase';

export type AiAction =
  | { type: 'create_task'; summary: string; assignee_id: string | null; assignee_name: string; description: string; project: string; due_date: string }
  | { type: 'update_task'; summary: string; task_id: string; priority?: 'HIGH' | 'MEDIUM' | 'LOW'; due_date?: string; assignee_id?: string }
  | { type: 'add_event'; summary: string; title: string; date: string };
/** The manager confirms these; nothing is changed until then. */
export interface AiProposal { actions: AiAction[]; state?: 'pending' | 'done' | 'cancelled'; result?: string }
export interface AiMessage { role: 'user' | 'assistant'; text: string; proposal?: AiProposal }
export interface AiAnswer { reply: string; proposal?: AiProposal }

/** Thrown when the server has no Gemini key yet, so the chat can say "not set up" instead of "error". */
export class AiNotConfiguredError extends Error {}

export const aiAssistantService = {
  /** Kesari only while testing; all managers once app_config.aiAssistantScope = 'managers' (migration 0102). */
  async canUse(): Promise<boolean> {
    const { data, error } = await supabase.rpc('can_use_ai_assistant');
    return !error && data === true;
  },
  /** Sends the conversation; the server answers from live team data. Task requests come back as a proposal to confirm; nothing is created until then. */
  async ask(messages: AiMessage[]): Promise<AiAnswer> {
    const { data, error } = await supabase.functions.invoke('ai-assistant', { body: { messages: messages.map(m => ({ role: m.role, text: m.text })) } });
    if (error) {
      let body: any = null;
      try { body = await (error as any).context?.json?.(); } catch { /* not JSON */ }
      if (body?.error === 'not_configured') throw new AiNotConfiguredError(body.message || 'The AI assistant is not set up yet.');
      throw new Error(body?.error || 'The AI could not answer right now. Try again.');
    }
    if (!data?.reply) throw new Error('The AI gave an empty answer. Try asking another way.');
    return { reply: data.reply as string, proposal: data.proposal?.actions?.length ? { actions: data.proposal.actions, state: 'pending' } : undefined };
  },
};
