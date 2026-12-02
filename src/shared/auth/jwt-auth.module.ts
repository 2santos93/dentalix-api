import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';

/**
 * DX-112 (BE-009): el `JwtService` que necesitan `JwtAuthGuard` y
 * `TokenService` (guard → TokenService → JwtService) en cada módulo con rutas
 * autenticadas. Se registra sin opciones a propósito: los secretos, la
 * caducidad y el algoritmo los pone `TokenService` en cada firma y
 * verificación (`jwt-policy.ts`), nunca el módulo. Es la única llamada a
 * `JwtModule.register` del código: un módulo lo importa en lugar de
 * registrar su propia copia.
 */
@Module({
  imports: [JwtModule.register({})],
  exports: [JwtModule],
})
export class JwtAuthModule {}
