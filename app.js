
const API = '/api/ventas';

// Registrar una venta
async function registrarVenta(event) {
  event.preventDefault();

  const mensaje = document.getElementById('mensaje');
  const formulario = document.getElementById('formVenta');

  const venta = {
    cliente: document.getElementById('cliente').value.trim(),
    producto: document.getElementById('producto').value.trim(),
    cantidad: Number(document.getElementById('cantidad').value),
    precioUnitario: Number(document.getElementById('precioUnitario').value),
    fecha: document.getElementById('fecha').value
  };

  try {
    const respuesta = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(venta)
    });

    const datos = await respuesta.json();

    mensaje.textContent = datos.mensaje || 'Solicitud procesada.';
    mensaje.style.color = respuesta.ok ? 'green' : 'crimson';

    if (respuesta.ok) {
      formulario.reset();
    }
  } catch (error) {
    mensaje.textContent = 'No fue posible conectar con el servidor.';
    mensaje.style.color = 'crimson';
  }
}

// Consultar todas las ventas
async function consultarVentas() {
  const tabla = document.getElementById('tablaVentas');
  const mensaje = document.getElementById('mensaje');

  try {
    const respuesta = await fetch(API);
    const ventas = await respuesta.json();

    tabla.innerHTML = '';

    if (!respuesta.ok) {
      mensaje.textContent = 'No se pudieron consultar las ventas.';
      return;
    }

    if (ventas.length === 0) {
      tabla.innerHTML = '<tr><td colspan="7">No hay ventas registradas.</td></tr>';
      return;
    }

    ventas.forEach(venta => {
      const fila = document.createElement('tr');

      [
        venta.id,
        venta.cliente,
        venta.producto,
        venta.cantidad,
        venta.precioUnitario,
        venta.fecha,
        venta.total
      ].forEach(valor => {
        const celda = document.createElement('td');
        celda.textContent = valor ?? '';
        fila.appendChild(celda);
      });

      tabla.appendChild(fila);
    });

    mensaje.textContent = 'Ventas consultadas correctamente.';
    mensaje.style.color = 'green';
  } catch (error) {
    mensaje.textContent = 'Error de conexión con el servidor.';
    mensaje.style.color = 'crimson';
  }
}

