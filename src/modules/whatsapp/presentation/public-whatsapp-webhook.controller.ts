import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  HttpCode,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { RateLimit } from '../../../shared/security/rate-limit.decorator';
import { NoStoreHeadersInterceptor } from '../../../shared/http/no-store-headers.interceptor';
import { currentRequestId } from '../../../shared/observability/request-context';
import { HandleWhatsappWebhookUseCase } from '../application/handle-whatsapp-webhook.use-case';

/** El cuerpo crudo lo guarda el parser de la ruta (config/body-limits.ts). */
export interface WebhookRequest {
  ip?: string;
  rawBody?: Buffer;
  headers: Record<string, string | string[] | undefined>;
}

export const INVALID_SIGNATURE_MESSAGE = 'Firma del webhook no válida.';
export const VERIFY_FAILED_MESSAGE = 'No se pudo verificar el webhook.';

// PÚBLICO — sin JwtAuthGuard: quien llama es Meta. Sin host de clínica: la
// clínica sale SOLO del número de destino del cuerpo, y el cuerpo solo cuenta
// con la firma HMAC de su app secret (DX-126). Límite propio por IP.
@ApiTags('public')
@UseInterceptors(NoStoreHeadersInterceptor)
@RateLimit('whatsapp-webhook')
@Controller('public/whatsapp/webhook')
export class PublicWhatsappWebhookController {
  constructor(private readonly webhook: HandleWhatsappWebhookUseCase) {}

  @Get()
  @Header('Content-Type', 'text/plain; charset=utf-8')
  @ApiOperation({
    summary: 'Alta del webhook de WhatsApp (verificación de Meta)',
    description:
      'Con `hub.mode=subscribe` y el verify token de una clínica, responde el `hub.challenge` en texto plano. Si no, 403.',
  })
  @ApiOkResponse({ description: 'El `hub.challenge` tal cual', type: String })
  @ApiForbiddenResponse({ description: VERIFY_FAILED_MESSAGE })
  async verify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ): Promise<string> {
    const echoed = await this.webhook.verifySubscription(
      typeof mode === 'string' ? mode : undefined,
      typeof token === 'string' ? token : undefined,
      typeof challenge === 'string' ? challenge : undefined,
    );
    if (echoed === null) throw new ForbiddenException(VERIFY_FAILED_MESSAGE);
    return echoed;
  }

  @Post()
  @HttpCode(200)
  @ApiOperation({
    summary: 'Eventos de WhatsApp (estados y respuestas del paciente)',
    description:
      'Firmado con `X-Hub-Signature-256` (HMAC-SHA256 del cuerpo crudo con el app secret de la clínica del número de destino). Firma ausente o inválida: 401 y nada cambia. Idempotente por wamid. Los botones Confirmar, Cancelar y Llamarme responden el enlace de confirmación de la cita (auditado con origen WHATSAPP); un texto libre marca la cita «Respondió por WhatsApp».',
  })
  @ApiOkResponse({ description: '{ "received": true }' })
  @ApiUnauthorizedResponse({ description: INVALID_SIGNATURE_MESSAGE })
  async receive(
    @Body() body: unknown,
    @Headers('x-hub-signature-256') signature: string | undefined,
    @Req() req: WebhookRequest,
  ): Promise<{ received: true }> {
    const userAgent = req.headers['user-agent'];
    const outcome = await this.webhook.receive(req.rawBody, signature, body, {
      ip: req.ip ?? null,
      userAgent: (Array.isArray(userAgent) ? userAgent[0] : userAgent) ?? null,
      requestId: currentRequestId() ?? null,
    });
    if (outcome === 'UNAUTHORIZED') {
      throw new UnauthorizedException(INVALID_SIGNATURE_MESSAGE);
    }
    return { received: true };
  }
}
