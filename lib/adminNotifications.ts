/**
 * Avisos administrativos do Filtra.AI, independentes dos e-mails dos clientes.
 * Usa a mesma infraestrutura de envio já configurada no serviço ativo.
 */
import { createHash } from 'node:crypto';
import { enviarEmail } from './mailer.js';

const DEFAULT_ADMIN_EMAIL = 'projetosaas1@gmail.com';

export async function notificarAdminEvento(
  evento: string,
  detalhes: Record<string, string | number | null | undefined> = {},
  chaveEvento: string
): Promise<void> {
  const destinatario = String(
    process.env.ADMIN_NOTIFICATION_EMAIL || DEFAULT_ADMIN_EMAIL
  ).trim().toLowerCase();

  if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}$/.test(destinatario)) {
    console.warn('[admin-notification] destinatário inválido; aviso ignorado');
    return;
  }

  const linhas = Object.entries(detalhes)
    .filter(([, valor]) => valor !== undefined && valor !== null && String(valor).trim() !== '')
    .map(([chave, valor]) => `${chave}: ${String(valor).slice(0, 250)}`);

  const idempotencyKey = `admin-${createHash('sha256').update(chaveEvento).digest('hex')}`;
  try {
    const result = await enviarEmail({
      to: destinatario,
      subject: `Filtra.AI — aviso administrativo: ${evento}`,
      text: [
        'O Filtra.AI registrou um evento operacional.',
        '',
        `Evento: ${evento}`,
        `Data: ${new Date().toISOString()}`,
        ...linhas,
        '',
        'Mensagem automática; não responder aos clientes por este aviso.',
      ].join('\\n'),
      purpose: 'admin_test',
      idempotencyKey,
    });
    if (!result.ok) {
      console.warn('[admin-notification] envio não confirmado:', result.error || result.mode);
    }
  } catch (error: any) {
    console.warn('[admin-notification] falha:', error?.message || error);
  }
}
