import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TokenService } from '../crypto/token.service';

/**
 * DX-112 (BE-009) y DX-056: lo que necesita `JwtAuthGuard` (guard →
 * TokenService → JwtService) en cada módulo con rutas autenticadas. Es el
 * único sitio que provee `TokenService` y que llama a `JwtModule.register`: un
 * módulo lo importa en vez de declarar los suyos.
 *
 * `JwtModule` se registra sin opciones a propósito: los secretos, la caducidad
 * y el algoritmo los pone `TokenService` en cada firma y verificación
 * (`jwt-policy.ts`), nunca el módulo.
 */
@Module({
  imports: [JwtModule.register({})],
  providers: [TokenService],
  exports: [JwtModule, TokenService],
})
export class JwtAuthModule {}
