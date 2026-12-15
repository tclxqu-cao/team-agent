import type { ISessionStore, Session } from '../../../domain/session/entities.js';
import type { Message } from '../../../domain/model/entities.js';
import type { AgentEvent } from '../../../domain/agent/entities.js';

export class InMemorySessionStore implements ISessionStore {
  private readonly sessions = new Map<string, Session>();

  async create(session: Session): Promise<Session> {
    this.sessions.set(session.id, session);
    return session;
  }

  async get(id: string): Promise<Session | null> {
    return this.sessions.get(id) ?? null;
  }

  async update(id: string, update: Partial<Session>): Promise<Session> {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`Session not found: ${id}`);
    Object.assign(session, update, { updated: new Date().toISOString() });
    return session;
  }

  async delete(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async list(projectId?: string): Promise<Session[]> {
    const all = Array.from(this.sessions.values());
    if (projectId) return all.filter((s) => s.projectId === projectId);
    return all;
  }

  async listChildren(parentId: string): Promise<Session[]> {
    return Array.from(this.sessions.values()).filter((s) => s.parentSessionId === parentId);
  }

  async addMessage(sessionId: string, message: Message): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.messages.push(message);
      session.updated = new Date().toISOString();
    }
  }

  async addEvent(sessionId: string, event: AgentEvent): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.events.push(event);
    }
  }

  async replaceMessages(sessionId: string, messages: Message[]): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.messages = [...messages];
      session.updated = new Date().toISOString();
    }
  }
}
