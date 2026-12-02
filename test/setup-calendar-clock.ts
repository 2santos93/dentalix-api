import { installCalendarClock } from './support/calendar-clock';

// DX-495 / DX-495-bis: el único reloj de los tests. Con FAKE_NOW (job
// «Fronteras de calendario» de la CI, o a mano en cualquier suite), cada
// fichero de test arranca con el reloj en esa hora. Sin FAKE_NOW no cambia
// nada; con la variable retirada de DX-460, falla.
installCalendarClock();
