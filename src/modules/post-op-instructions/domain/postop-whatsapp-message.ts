/**
 * Mensaje de WhatsApp con el enlace a las indicaciones. A propósito NO recibe
 * el título ni el texto de la plantilla: el procedimiento del paciente no debe
 * viajar en un canal de mensajería, solo el enlace.
 */
export function postOpWhatsAppMessage(input: {
  firstName: string;
  clinicName: string;
  url: string;
  /** DX-565-ter: el idioma del mensaje (sin él, español). */
  language?: 'es' | 'en';
}): string {
  const { firstName, clinicName, url } = input;
  if (input.language === 'en') {
    return `Hello ${firstName}, this is ${clinicName}. Here are your care instructions after your visit: ${url}`;
  }
  return `Hola ${firstName}, te saludamos de ${clinicName}. Aquí tienes tus indicaciones de cuidado tras la visita: ${url}`;
}
