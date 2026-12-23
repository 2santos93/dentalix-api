import type {
  AuditRequestContext,
  AuditRequestMeta,
} from '../../../audit/domain/audit-request-context';
import type {
  AssistantContext,
  AssistantDecision,
  AssistantSession,
} from '../whatsapp-assistant';
import type { AssistantSettingsInput } from '../whatsapp-assistant-settings';

export const WHATSAPP_ASSISTANT_REPOSITORY = Symbol(
  'WHATSAPP_ASSISTANT_REPOSITORY',
);

/** Los ajustes de una sede; sin fila guardada, los de fábrica (apagado). */
export interface AssistantSettingsView extends AssistantSettingsInput {
  locationId: string;
  locationName: string;
  updatedAt: Date | null;
}

export interface ConverseInput {
  phoneHash: string;
  /** E.164 con `+`: para buscar a sus pacientes. */
  mobile: string;
  /** El mismo, si se puede guardar en la tarea para contestar. */
  contactPhone: string | null;
  /** Pacientes cuyos avisos van a ese móvil (DX-126-ter). */
  dependentIds: readonly string[];
  now: Date;
  request: AuditRequestMeta | null;
}

/**
 * Todo bajo la clínica del contexto (RLS). Las sesiones y las tareas del
 * asistente nunca guardan el teléfono en claro salvo `contactPhone`, que
 * recepción necesita para contestar.
 */
export interface WhatsappAssistantRepository {
  /** Sedes vivas con el asistente encendido. */
  activeLocationIds(): Promise<string[]>;
  /**
   * Un mensaje de la conversación, en UNA transacción con su fila bloqueada
   * (dos mensajes a la vez van uno detrás de otro): aplica el límite por
   * número, carga el contexto, llama a `decide`, guarda la sesión y, si pasa
   * a recepción, abre su tarea (o añade el mensaje a la que sigue abierta)
   * con su auditoría. null = no se atiende (límite o ninguna sede activa).
   */
  converse(
    input: ConverseInput,
    decide: (
      session: AssistantSession,
      context: AssistantContext,
    ) => AssistantDecision,
  ): Promise<AssistantDecision | null>;
  /** «Atendido por el asistente» en la cita. */
  markAppointment(appointmentId: string, now: Date): Promise<void>;
  /** Deja constancia del envío ANTES de llamar al proveedor (SENDING). */
  recordOutgoing(input: {
    id: string;
    recipientMasked: string;
    recipientHash: string;
    sendingUntil: Date;
  }): Promise<void>;

  listSettings(): Promise<AssistantSettingsView[]>;
  /** null = la sede no existe (o está retirada). Auditado con antes y después. */
  saveSettings(
    locationId: string,
    input: AssistantSettingsInput,
    audit: AuditRequestContext,
  ): Promise<AssistantSettingsView | null>;
}
