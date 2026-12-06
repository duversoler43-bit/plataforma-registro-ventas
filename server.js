
// ======================================================
// PLATAFORMA DE VENTAS - SERVIDOR PRINCIPAL
// Node.js + Express + MongoDB + Brevo
// ======================================================

const path = require('path');
const https = require('https');
const express = require('express');
const { MongoClient, ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');

require('dotenv').config();

const app = express();
const PORT = Number(process.env.PORT || 3001);

// ======================================================
// CONFIGURACIÓN GENERAL
// ======================================================

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

const mongoClient = new MongoClient(
    process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017'
);

let db;
let usuarios;
let productos;
let clientes;
let ventas;
let posventa;
let garantias;
let configuracion;

// ======================================================
// CONFIGURACIÓN DEL CORREO - BREVO API HTTPS
// ======================================================

const brevoApiKey = (process.env.BREVO_API_KEY || '').trim();

const brevoRemitente = (
    process.env.BREVO_SENDER_EMAIL ||
    process.env.SMTP_FROM ||
    process.env.SMTP_USER ||
    ''
).trim();

const brevoNombreRemitente = (
    process.env.BREVO_SENDER_NAME ||
    'DUVER REGISTRO'
).trim();

// ======================================================
// FUNCIONES AUXILIARES
// ======================================================

function texto(valor) {
    return typeof valor === 'string' ? valor.trim() : '';
}

function correoValido(correo) {
    return typeof correo === 'string' &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo.trim());
}

function generarCodigo() {
    return crypto.randomInt(100000, 1000000).toString();
}

function hashCodigo(codigo) {
    return crypto.createHash('sha256').update(codigo).digest('hex');
}

function idValido(id) {
    return typeof id === 'string' &&
        ObjectId.isValid(id) &&
        new ObjectId(id).toString() === id;
}

function numeroPositivo(valor) {
    return typeof valor === 'number' &&
        Number.isFinite(valor) &&
        valor > 0;
}

function fechaValida(fecha) {
    if (
        typeof fecha !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(fecha)
    ) {
        return false;
    }

    const fechaObjeto = new Date(`${fecha}T00:00:00Z`);

    return !Number.isNaN(fechaObjeto.getTime()) &&
        fechaObjeto.toISOString().slice(0, 10) === fecha;
}

function fechaActual() {
    const fecha = new Date();

    const anio = fecha.getFullYear();
    const mes = String(fecha.getMonth() + 1).padStart(2, '0');
    const dia = String(fecha.getDate()).padStart(2, '0');

    return `${anio}-${mes}-${dia}`;
}

function escaparHTML(valor) {
    return String(valor).replace(/[&<>"']/g, caracter => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[caracter]);
}

function errorServidor(res, error, mensaje) {
    console.error(error);

    return res.status(500).json({
        mensaje: mensaje || 'Ocurrió un error en el servidor.'
    });
}

function convertirId(id) {
    return new ObjectId(id);
}

// ======================================================
// FUNCIÓN PARA ENVIAR CORREOS MEDIANTE BREVO
// No utiliza SMTP. Se conecta por HTTPS al puerto 443.
// ======================================================

function enviarCorreo({ to, subject, text, html }) {
    return new Promise((resolve, reject) => {

        if (!brevoApiKey) {
            return reject(
                new Error('Falta configurar BREVO_API_KEY en Render.')
            );
        }

        if (!correoValido(brevoRemitente)) {
            return reject(
                new Error('El correo remitente de Brevo no es válido.')
            );
        }

        if (!correoValido(to)) {
            return reject(
                new Error('El correo del destinatario no es válido.')
            );
        }

        const contenido = html
            ? { htmlContent: html }
            : { textContent: text || '' };

        const datos = JSON.stringify({
            sender: {
                name: brevoNombreRemitente,
                email: brevoRemitente
            },
            to: [
                {
                    email: to
                }
            ],
            subject,
            ...contenido
        });

        const opciones = {
            hostname: 'api.brevo.com',
            port: 443,
            path: '/v3/smtp/email',
            method: 'POST',
            headers: {
                'accept': 'application/json',
                'api-key': brevoApiKey,
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(datos)
            }
        };

        const peticion = https.request(opciones, respuesta => {
            let cuerpo = '';

            respuesta.setEncoding('utf8');

            respuesta.on('data', fragmento => {
                cuerpo += fragmento;
            });

            respuesta.on('end', () => {
                let resultado = {};

                try {
                    resultado = cuerpo ? JSON.parse(cuerpo) : {};
                } catch (error) {
                    resultado = { respuesta: cuerpo };
                }

                const estado = respuesta.statusCode || 500;

                if (estado < 200 || estado >= 300) {
                    const detalle =
                        resultado.message ||
                        resultado.code ||
                        resultado.respuesta ||
                        'Brevo no pudo aceptar el correo.';

                    const errorBrevo = new Error(
                        `Brevo respondió HTTP ${estado}: ${detalle}`
                    );

                    errorBrevo.code = 'BREVO_API_ERROR';
                    errorBrevo.statusCode = estado;

                    return reject(errorBrevo);
                }

                resolve(resultado);
            });
        });

        peticion.setTimeout(20000, () => {
            const error = new Error(
                'Se agotó el tiempo de conexión con Brevo.'
            );

            error.code = 'ETIMEDOUT';
            peticion.destroy(error);
        });

        peticion.on('error', error => {
            reject(error);
        });

        peticion.write(datos);
        peticion.end();
    });
}

// ======================================================
// AUTENTICACIÓN
// ======================================================

const claveAutenticacion =
    process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');

function crearToken(usuarioId) {
    const contenido = {
        sub: usuarioId.toString(),
        exp: Date.now() + (7 * 24 * 60 * 60 * 1000)
    };

    const payload = Buffer
        .from(JSON.stringify(contenido))
        .toString('base64url');

    const firma = crypto
        .createHmac('sha256', claveAutenticacion)
        .update(payload)
        .digest('base64url');

    return `${payload}.${firma}`;
}

function verificarToken(token) {
    try {
        const partes = token.split('.');

        if (partes.length !== 2) {
            return null;
        }

        const [payload, firma] = partes;

        const firmaCorrecta = crypto
            .createHmac('sha256', claveAutenticacion)
            .update(payload)
            .digest('base64url');

        const firmaBuffer = Buffer.from(firma);
        const firmaCorrectaBuffer = Buffer.from(firmaCorrecta);

        if (firmaBuffer.length !== firmaCorrectaBuffer.length) {
            return null;
        }

        if (!crypto.timingSafeEqual(firmaBuffer, firmaCorrectaBuffer)) {
            return null;
        }

        const contenido = JSON.parse(
            Buffer.from(payload, 'base64url').toString('utf8')
        );

        if (
            !contenido.sub ||
            !idValido(contenido.sub) ||
            contenido.exp < Date.now()
        ) {
            return null;
        }

        return contenido;

    } catch (error) {
        return null;
    }
}

function proteger(req, res, next) {
    const autorizacion = req.headers.authorization || '';

    if (!autorizacion.startsWith('Bearer ')) {
        return res.status(401).json({
            mensaje: 'Debes iniciar sesión para utilizar esta función.'
        });
    }

    const token = autorizacion.substring(7);
    const contenido = verificarToken(token);

    if (!contenido) {
        return res.status(401).json({
            mensaje: 'La sesión no es válida o ha vencido.'
        });
    }

    req.usuarioId = convertirId(contenido.sub);

    next();
}

// ======================================================
// PÁGINA PRINCIPAL Y ESTADO DEL SERVIDOR
// ======================================================

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/start-express', (req, res) => {
    res.send('<h1>Express está funcionando correctamente</h1>');
});

app.get('/api/estado', (req, res) => {
    res.json({
        servidor: 'funcionando',
        baseDatos: db ? 'conectada' : 'desconectada',
        base: process.env.MONGODB_DB || 'plataforma_ventas'
    });
});

// ======================================================
// REGISTRO DE USUARIOS
// ======================================================

app.post('/api/registrar', async (req, res) => {
    try {
        const { nombre, correo, contrasena } = req.body || {};

        if (
            !texto(nombre) ||
            !correoValido(correo) ||
            typeof contrasena !== 'string' ||
            contrasena.length < 8
        ) {
            return res.status(400).json({
                mensaje: 'Ingresa un nombre, un correo válido y una contraseña de mínimo 8 caracteres.'
            });
        }

        const email = correo.trim().toLowerCase();
        const existente = await usuarios.findOne({ correo: email });

        if (existente && existente.emailVerificado) {
            return res.status(409).json({
                mensaje: 'Este correo ya tiene una cuenta verificada.'
            });
        }

        const codigo = generarCodigo();

        const datosUsuario = {
            nombre: texto(nombre),
            correo: email,
            contrasena: await bcrypt.hash(contrasena, 12),
            emailVerificado: false,
            codigoVerificacion: hashCodigo(codigo),
            codigoExpira: new Date(Date.now() + 10 * 60 * 1000),
            fechaRegistro: existente?.fechaRegistro || new Date(),
            rol: existente?.rol || 'administrador'
        };

        await usuarios.updateOne(
            { correo: email },
            { $set: datosUsuario },
            { upsert: true }
        );

        try {
            await enviarCorreo({
                to: email,
                subject: 'Código de verificación de tu cuenta',
                text:
                    `Hola ${texto(nombre)}. ` +
                    `Tu código de verificación es: ${codigo}. ` +
                    'Este código vence en 10 minutos.',
                html: `
                    <h2>Verificación de cuenta</h2>
                    <p>Hola ${escaparHTML(nombre)}, utiliza este código:</p>
                    <h1 style="letter-spacing:6px">${codigo}</h1>
                    <p>El código vence en 10 minutos.</p>
                `
            });

            console.log(`Correo de verificación aceptado por Brevo para ${email}.`);

        } catch (errorCorreo) {
            console.error('ERROR AL ENVIAR CORREO DE REGISTRO CON BREVO');
            console.error('Código:', errorCorreo.code || 'No disponible');
            console.error('Respuesta:', errorCorreo.message);

            return res.status(202).json({
                mensaje: 'La cuenta quedó registrada, pero no fue posible enviar el código. Revisa la configuración del correo y solicita uno nuevo.',
                requiereVerificacion: true,
                correo: email
            });
        }

        res.status(201).json({
            mensaje: 'Te enviamos un código de verificación a tu correo. Tiene una validez de 10 minutos.',
            requiereVerificacion: true,
            correo: email
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible completar el registro. Revisa la información y la conexión con MongoDB.'
        );
    }
});

// ======================================================
// REENVIAR CÓDIGO DE VERIFICACIÓN
// ======================================================

app.post('/api/reenviar-codigo', async (req, res) => {
    try {
        const { correo } = req.body || {};

        if (!correoValido(correo)) {
            return res.status(400).json({
                mensaje: 'Ingresa un correo electrónico válido.'
            });
        }

        const email = correo.trim().toLowerCase();
        const usuario = await usuarios.findOne({ correo: email });

        if (!usuario) {
            return res.status(404).json({
                mensaje: 'No encontramos una cuenta con ese correo.'
            });
        }

        if (usuario.emailVerificado) {
            return res.json({
                mensaje: 'Esta cuenta ya está verificada. Puedes iniciar sesión.'
            });
        }

        const codigo = generarCodigo();

        await usuarios.updateOne(
            { _id: usuario._id },
            {
                $set: {
                    codigoVerificacion: hashCodigo(codigo),
                    codigoExpira: new Date(Date.now() + 10 * 60 * 1000)
                }
            }
        );

        try {
            await enviarCorreo({
                to: email,
                subject: 'Nuevo código de verificación',
                text: `Tu nuevo código de verificación es: ${codigo}. Este código vence en 10 minutos.`,
                html: `
                    <h2>Nuevo código de verificación</h2>
                    <h1 style="letter-spacing:6px">${codigo}</h1>
                    <p>El código vence en 10 minutos.</p>
                `
            });

            console.log(`Nuevo código de verificación aceptado por Brevo para ${email}.`);

        } catch (errorCorreo) {
            console.error('ERROR AL REENVIAR EL CÓDIGO CON BREVO');
            console.error('Código:', errorCorreo.code || 'No disponible');
            console.error('Respuesta:', errorCorreo.message);

            return res.status(502).json({
                mensaje: 'No fue posible enviar el correo mediante Brevo. Revisa la configuración e intenta nuevamente.'
            });
        }

        res.json({
            mensaje: 'Te enviamos un nuevo código de verificación.'
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible reenviar el código.'
        );
    }
});

// ======================================================
// VERIFICAR CUENTA
// ======================================================

app.post('/api/verificar-cuenta', async (req, res) => {
    try {
        const { correo, codigo } = req.body || {};

        if (
            !correoValido(correo) ||
            !/^\d{6}$/.test(String(codigo || ''))
        ) {
            return res.status(400).json({
                mensaje: 'Ingresa un correo válido y un código de seis dígitos.'
            });
        }

        const email = correo.trim().toLowerCase();

        const usuario = await usuarios.findOne({
            correo: email
        });

        if (!usuario) {
            return res.status(404).json({
                mensaje: 'No encontramos una cuenta con ese correo.'
            });
        }

        if (usuario.emailVerificado) {
            return res.json({
                mensaje: 'Esta cuenta ya está verificada.'
            });
        }

        if (
            !usuario.codigoExpira ||
            usuario.codigoExpira < new Date()
        ) {
            return res.status(400).json({
                mensaje: 'El código ha vencido. Debes solicitar uno nuevo.'
            });
        }

        if (
            hashCodigo(String(codigo)) !==
            usuario.codigoVerificacion
        ) {
            return res.status(400).json({
                mensaje: 'El código de verificación es incorrecto.'
            });
        }

        await usuarios.updateOne(
            { _id: usuario._id },
            {
                $set: {
                    emailVerificado: true
                },
                $unset: {
                    codigoVerificacion: '',
                    codigoExpira: ''
                }
            }
        );

        res.json({
            mensaje: '¡Tu cuenta ha sido verificada correctamente!'
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'Ocurrió un error al verificar la cuenta.'
        );
    }
});

// ======================================================
// RECUPERAR USUARIO - ENVIAR DATOS DE ACCESO
// ======================================================

app.post('/api/recuperar-usuario', async (req, res) => {
    try {
        const correoIngresado = texto(req.body?.correo).toLowerCase();

        if (!correoValido(correoIngresado)) {
            return res.status(400).json({
                mensaje: 'Ingresa un correo electrónico válido.'
            });
        }

        const respuesta = {
            mensaje: 'Si encontramos una cuenta verificada con ese correo, enviaremos la información de acceso.'
        };

        const usuarioEncontrado = await usuarios.findOne({
            correo: correoIngresado,
            emailVerificado: true
        });

        if (!usuarioEncontrado) {
            return res.json(respuesta);
        }

        await enviarCorreo({
            to: usuarioEncontrado.correo,
            subject: 'Recuperación de usuario - DUVER REGISTRO',
            text:
                `Hola ${usuarioEncontrado.nombre}.\n\n` +
                'Estos son los datos de tu cuenta:\n' +
                `Nombre: ${usuarioEncontrado.nombre}\n` +
                `Correo para iniciar sesión: ${usuarioEncontrado.correo}\n\n` +
                'Este proceso no modifica tu contraseña.',
            html: `
                <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;padding:25px;color:#172b45">
                    <h2 style="color:#0F2744">DUVER REGISTRO</h2>
                    <h3>Recuperación de usuario</h3>
                    <p>Hola ${escaparHTML(usuarioEncontrado.nombre)}.</p>
                    <p>Estos son los datos de tu cuenta:</p>
                    <div style="background:#f1f5f9;padding:18px;border-radius:10px">
                        <p><strong>Nombre:</strong> ${escaparHTML(usuarioEncontrado.nombre)}</p>
                        <p><strong>Correo para iniciar sesión:</strong> ${escaparHTML(usuarioEncontrado.correo)}</p>
                    </div>
                    <p>Este proceso no modifica tu contraseña.</p>
                </div>
            `
        });

        console.log(`Información de usuario aceptada por Brevo para ${correoIngresado}.`);

        return res.json(respuesta);

    } catch (error) {
        console.error('Error al recuperar usuario:', error);

        return res.status(502).json({
            mensaje: 'No fue posible enviar la información. Intenta nuevamente más tarde.'
        });
    }
});

// ======================================================
// RECUPERAR CONTRASEÑA - SOLICITAR CÓDIGO
// ======================================================

app.post('/api/recuperar-contrasena', async (req, res) => {
    try {
        const { correo } = req.body || {};

        if (!correoValido(correo)) {
            return res.status(400).json({
                mensaje: 'Ingresa un correo electrónico válido.'
            });
        }

        const email = correo.trim().toLowerCase();

        const usuario = await usuarios.findOne({
            correo: email,
            emailVerificado: true
        });

        if (!usuario) {
            return res.json({
                mensaje: 'Si el correo corresponde a una cuenta verificada, recibirás un código de recuperación.'
            });
        }

        const codigo = generarCodigo();

        await usuarios.updateOne(
            { _id: usuario._id },
            {
                $set: {
                    codigoRecuperacion: hashCodigo(codigo),
                    codigoRecuperacionExpira:
                        new Date(Date.now() + 10 * 60 * 1000),
                    intentosRecuperacion: 0
                },
                $unset: {
                    tokenRecuperacion: '',
                    tokenRecuperacionExpira: ''
                }
            }
        );

        try {
            await enviarCorreo({
                to: email,
                subject: 'Recuperación de contraseña - DUVER REGISTRO',
                text:
                    `Tu código para recuperar la contraseña es ${codigo}. ` +
                    'Este código vence en 10 minutos.',
                html: `
                    <div style="font-family:Arial,sans-serif;padding:20px">
                        <h2>DUVER REGISTRO</h2>
                        <h3>Recuperación de contraseña</h3>
                        <p>Utiliza el siguiente código para continuar:</p>
                        <h1 style="letter-spacing:8px;color:#0095FF">
                            ${codigo}
                        </h1>
                        <p>Este código vence en 10 minutos.</p>
                        <p>Si no solicitaste este cambio, ignora este mensaje.</p>
                    </div>
                `
            });

            console.log(`Código de recuperación aceptado por Brevo para ${email}.`);

        } catch (errorCorreo) {
            console.error('Error enviando código de recuperación con Brevo:', errorCorreo.message);

            await usuarios.updateOne(
                { _id: usuario._id },
                {
                    $unset: {
                        codigoRecuperacion: '',
                        codigoRecuperacionExpira: '',
                        intentosRecuperacion: ''
                    }
                }
            );

            return res.status(502).json({
                mensaje: 'No fue posible enviar el correo mediante Brevo. Intenta nuevamente.'
            });
        }

        res.json({
            mensaje: 'Si el correo corresponde a una cuenta verificada, recibirás un código de recuperación.'
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible solicitar la recuperación de contraseña.'
        );
    }
});

// ======================================================
// RECUPERAR CONTRASEÑA - VERIFICAR CÓDIGO
// ======================================================

app.post('/api/verificar-codigo-recuperacion', async (req, res) => {
    try {
        const { correo, codigo } = req.body || {};

        if (
            !correoValido(correo) ||
            !/^\d{6}$/.test(String(codigo || ''))
        ) {
            return res.status(400).json({
                mensaje: 'Ingresa un correo válido y un código de seis dígitos.'
            });
        }

        const email = correo.trim().toLowerCase();

        const usuario = await usuarios.findOne({
            correo: email,
            emailVerificado: true
        });

        if (!usuario || !usuario.codigoRecuperacion) {
            return res.status(400).json({
                mensaje: 'El código no es válido o debes solicitar uno nuevo.'
            });
        }

        if (
            !usuario.codigoRecuperacionExpira ||
            usuario.codigoRecuperacionExpira < new Date()
        ) {
            await usuarios.updateOne(
                { _id: usuario._id },
                {
                    $unset: {
                        codigoRecuperacion: '',
                        codigoRecuperacionExpira: '',
                        intentosRecuperacion: ''
                    }
                }
            );

            return res.status(400).json({
                mensaje: 'El código ha vencido. Solicita uno nuevo.'
            });
        }

        const intentos = usuario.intentosRecuperacion || 0;

        if (intentos >= 5) {
            await usuarios.updateOne(
                { _id: usuario._id },
                {
                    $unset: {
                        codigoRecuperacion: '',
                        codigoRecuperacionExpira: '',
                        intentosRecuperacion: ''
                    }
                }
            );

            return res.status(429).json({
                mensaje: 'Has superado el número de intentos. Solicita un nuevo código.'
            });
        }

        const codigoCorrecto =
            hashCodigo(String(codigo)) === usuario.codigoRecuperacion;

        if (!codigoCorrecto) {
            await usuarios.updateOne(
                { _id: usuario._id },
                {
                    $inc: {
                        intentosRecuperacion: 1
                    }
                }
            );

            return res.status(400).json({
                mensaje: 'El código ingresado es incorrecto.'
            });
        }

        const tokenRecuperacion =
            crypto.randomBytes(32).toString('hex');

        await usuarios.updateOne(
            { _id: usuario._id },
            {
                $set: {
                    tokenRecuperacion: hashCodigo(tokenRecuperacion),
                    tokenRecuperacionExpira:
                        new Date(Date.now() + 10 * 60 * 1000)
                },
                $unset: {
                    codigoRecuperacion: '',
                    codigoRecuperacionExpira: '',
                    intentosRecuperacion: ''
                }
            }
        );

        res.json({
            mensaje: 'Código verificado correctamente. Ahora puedes establecer una nueva contraseña.',
            tokenRecuperacion
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible verificar el código.'
        );
    }
});

// ======================================================
// RECUPERAR CONTRASEÑA - GUARDAR NUEVA CONTRASEÑA
// ======================================================

app.post('/api/restablecer-contrasena', async (req, res) => {
    try {
        const {
            correo,
            tokenRecuperacion,
            nuevaContrasena
        } = req.body || {};

        if (
            !correoValido(correo) ||
            typeof tokenRecuperacion !== 'string' ||
            tokenRecuperacion.length !== 64 ||
            typeof nuevaContrasena !== 'string' ||
            nuevaContrasena.length < 8
        ) {
            return res.status(400).json({
                mensaje: 'Revisa el correo, el permiso de recuperación y la nueva contraseña. Debe tener mínimo 8 caracteres.'
            });
        }

        const email = correo.trim().toLowerCase();

        const usuario = await usuarios.findOne({
            correo: email,
            emailVerificado: true
        });

        if (
            !usuario ||
            !usuario.tokenRecuperacion ||
            !usuario.tokenRecuperacionExpira ||
            usuario.tokenRecuperacionExpira < new Date() ||
            hashCodigo(tokenRecuperacion) !== usuario.tokenRecuperacion
        ) {
            return res.status(400).json({
                mensaje: 'El permiso de recuperación no es válido o ha vencido. Solicita un nuevo código.'
            });
        }

        const contrasenaHash = await bcrypt.hash(
            nuevaContrasena,
            12
        );

        const resultado = await usuarios.updateOne(
            {
                _id: usuario._id,
                tokenRecuperacion: usuario.tokenRecuperacion
            },
            {
                $set: {
                    contrasena: contrasenaHash,
                    fechaCambioContrasena: new Date()
                },
                $unset: {
                    tokenRecuperacion: '',
                    tokenRecuperacionExpira: ''
                }
            }
        );

        if (!resultado.modifiedCount) {
            return res.status(400).json({
                mensaje: 'No fue posible actualizar la contraseña. Solicita un nuevo código.'
            });
        }

        res.json({
            mensaje: '¡Tu contraseña fue actualizada correctamente! Ya puedes iniciar sesión.'
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible actualizar la contraseña.'
        );
    }
});

// ======================================================
// INICIAR SESIÓN
// ======================================================

app.post('/api/login', async (req, res) => {
    try {
        const datos = req.body || {};
        const correoIngresado = texto(
            datos.correo || datos.usuario
        ).toLowerCase();

        const contrasena = datos.contrasena;

        if (
            !correoValido(correoIngresado) ||
            typeof contrasena !== 'string' ||
            !contrasena
        ) {
            return res.status(400).json({
                mensaje: 'Ingresa tu correo y contraseña.'
            });
        }

        const usuario = await usuarios.findOne({
            correo: correoIngresado
        });

        if (!usuario) {
            return res.status(401).json({
                mensaje: 'El correo o la contraseña son incorrectos.'
            });
        }

        if (!usuario.emailVerificado) {
            return res.status(403).json({
                mensaje: 'Primero debes verificar tu correo electrónico.'
            });
        }

        const contrasenaCorrecta = await bcrypt.compare(
            contrasena,
            usuario.contrasena
        );

        if (!contrasenaCorrecta) {
            return res.status(401).json({
                mensaje: 'El correo o la contraseña son incorrectos.'
            });
        }

        const token = crearToken(usuario._id);

        res.json({
            mensaje: 'Inicio de sesión correcto.',
            token,
            usuario: {
                id: usuario._id,
                nombre: usuario.nombre,
                correo: usuario.correo,
                rol: usuario.rol
            }
        });

    } catch (error) {
        errorServidor(
            res,
            error,
            'No fue posible iniciar sesión.'
        );
    }
});

// ======================================================
// PROTEGER LOS MÓDULOS DE LA PLATAFORMA
// ======================================================

app.use('/api/productos', proteger);
app.use('/api/clientes', proteger);
app.use('/api/ventas', proteger);
app.use('/api/posventa', proteger);
app.use('/api/garantias', proteger);
app.use('/api/configuracion', proteger);

// ======================================================
// INVENTARIO - CONSULTAR PRODUCTOS
// ======================================================

app.get('/api/productos', async (req, res) => {
    try {
        const filtro = {
            usuarioId: req.usuarioId
        };

        if (req.query.buscar) {
            const busqueda = String(req.query.buscar).trim();

            filtro.$or = [
                { nombre: { $regex: busqueda, $options: 'i' } },
                { sku: { $regex: busqueda, $options: 'i' } },
                { codigoBarras: { $regex: busqueda, $options: 'i' } }
            ];
        }

        const lista = await productos
            .find(filtro)
            .sort({ nombre: 1 })
            .toArray();

        res.json(lista);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// INVENTARIO - REGISTRAR PRODUCTO
// ======================================================

app.post('/api/productos', async (req, res) => {
    try {
        const {
            nombre,
            sku,
            codigoBarras,
            descripcion,
            categoria,
            precio,
            costo,
            stock,
            stockMinimo
        } = req.body || {};

        if (
            !texto(nombre) ||
            !texto(sku) ||
            !numeroPositivo(precio) ||
            !Number.isInteger(stock) ||
            stock < 0
        ) {
            return res.status(400).json({
                mensaje: 'Nombre, SKU, precio mayor que cero y stock entero igual o superior a cero son obligatorios.'
            });
        }

        const nuevoProducto = {
            usuarioId: req.usuarioId,
            nombre: texto(nombre),
            sku: texto(sku).toUpperCase(),
            descripcion: texto(descripcion),
            categoria: texto(categoria),
            precio,
            costo: numeroPositivo(costo) ? costo : 0,
            stock,
            stockMinimo:
                Number.isInteger(stockMinimo) && stockMinimo >= 0
                    ? stockMinimo
                    : 0,
            activo: true,
            fechaCreacion: new Date(),
            fechaActualizacion: new Date()
        };

        if (texto(codigoBarras)) {
            nuevoProducto.codigoBarras = texto(codigoBarras);
        }

        await productos.insertOne(nuevoProducto);

        res.status(201).json({
            mensaje: 'Producto registrado correctamente.',
            producto: nuevoProducto
        });

    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                mensaje: 'Ya existe un producto con ese SKU o código de barras.'
            });
        }

        errorServidor(res, error);
    }
});

// ======================================================
// INVENTARIO - ACTUALIZAR PRODUCTO
// ======================================================

app.put('/api/productos/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const {
            nombre,
            sku,
            codigoBarras,
            descripcion,
            categoria,
            precio,
            costo,
            stock,
            stockMinimo,
            activo
        } = req.body || {};

        if (
            !texto(nombre) ||
            !texto(sku) ||
            !numeroPositivo(precio) ||
            !Number.isInteger(stock) ||
            stock < 0
        ) {
            return res.status(400).json({
                mensaje: 'Revisa el nombre, SKU, precio y stock.'
            });
        }

        const cambios = {
            nombre: texto(nombre),
            sku: texto(sku).toUpperCase(),
            descripcion: texto(descripcion),
            categoria: texto(categoria),
            precio,
            costo: numeroPositivo(costo) ? costo : 0,
            stock,
            stockMinimo:
                Number.isInteger(stockMinimo) && stockMinimo >= 0
                    ? stockMinimo
                    : 0,
            activo: activo !== false,
            fechaActualizacion: new Date()
        };

        if (texto(codigoBarras)) {
            cambios.codigoBarras = texto(codigoBarras);
        } else {
            cambios.codigoBarras = null;
        }

        const resultado = await productos.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            { $set: cambios }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'Producto no encontrado.'
            });
        }

        const productoActualizado = await productos.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Producto actualizado correctamente.',
            producto: productoActualizado
        });

    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                mensaje: 'Ese SKU o código de barras ya está registrado.'
            });
        }

        errorServidor(res, error);
    }
});

// ======================================================
// INVENTARIO - DESACTIVAR PRODUCTO
// ======================================================

app.delete('/api/productos/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const resultado = await productos.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            {
                $set: {
                    activo: false,
                    fechaActualizacion: new Date()
                }
            }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'Producto no encontrado.'
            });
        }

        res.json({
            mensaje: 'Producto desactivado. Se conserva el historial de ventas.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// CLIENTES - CONSULTAR
// ======================================================

app.get('/api/clientes', async (req, res) => {
    try {
        const filtro = {
            usuarioId: req.usuarioId
        };

        if (req.query.buscar) {
            const busqueda = String(req.query.buscar).trim();

            filtro.$or = [
                { nombre: { $regex: busqueda, $options: 'i' } },
                { documento: { $regex: busqueda, $options: 'i' } },
                { telefono: { $regex: busqueda, $options: 'i' } },
                { correo: { $regex: busqueda, $options: 'i' } }
            ];
        }

        const lista = await clientes
            .find(filtro)
            .sort({ nombre: 1 })
            .toArray();

        res.json(lista);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// CLIENTES - REGISTRAR
// ======================================================

app.post('/api/clientes', async (req, res) => {
    try {
        const {
            nombre,
            documento,
            telefono,
            correo,
            direccion
        } = req.body || {};

        if (!texto(nombre)) {
            return res.status(400).json({
                mensaje: 'El nombre del cliente es obligatorio.'
            });
        }

        if (texto(correo) && !correoValido(correo)) {
            return res.status(400).json({
                mensaje: 'El correo del cliente no es válido.'
            });
        }

        const nuevoCliente = {
            usuarioId: req.usuarioId,
            nombre: texto(nombre),
            telefono: texto(telefono),
            correo: texto(correo).toLowerCase(),
            direccion: texto(direccion),
            fechaRegistro: new Date()
        };

        if (texto(documento)) {
            nuevoCliente.documento = texto(documento);
        }

        await clientes.insertOne(nuevoCliente);

        res.status(201).json({
            mensaje: 'Cliente registrado correctamente.',
            cliente: nuevoCliente
        });

    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                mensaje: 'Ya existe un cliente con ese documento.'
            });
        }

        errorServidor(res, error);
    }
});

// ======================================================
// CLIENTES - ACTUALIZAR
// ======================================================

app.put('/api/clientes/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const {
            nombre,
            documento,
            telefono,
            correo,
            direccion
        } = req.body || {};

        if (!texto(nombre)) {
            return res.status(400).json({
                mensaje: 'El nombre es obligatorio.'
            });
        }

        if (texto(correo) && !correoValido(correo)) {
            return res.status(400).json({
                mensaje: 'El correo no es válido.'
            });
        }

        const cambios = {
            nombre: texto(nombre),
            telefono: texto(telefono),
            correo: texto(correo).toLowerCase(),
            direccion: texto(direccion),
            documento: texto(documento),
            fechaActualizacion: new Date()
        };

        const resultado = await clientes.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            { $set: cambios }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'Cliente no encontrado.'
            });
        }

        const clienteActualizado = await clientes.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Cliente actualizado correctamente.',
            cliente: clienteActualizado
        });

    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                mensaje: 'Ese documento ya está registrado.'
            });
        }

        errorServidor(res, error);
    }
});

// ======================================================
// CLIENTES - ELIMINAR
// ======================================================

app.delete('/api/clientes/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const resultado = await clientes.deleteOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        if (!resultado.deletedCount) {
            return res.status(404).json({
                mensaje: 'Cliente no encontrado.'
            });
        }

        res.json({
            mensaje: 'Cliente eliminado. Las ventas históricas se conservan.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// VENTAS - CONSULTAR
// ======================================================

app.get('/api/ventas', async (req, res) => {
    try {
        const filtro = {
            usuarioId: req.usuarioId
        };

        if (req.query.fecha) {
            filtro.fecha = String(req.query.fecha);
        }

        if (req.query.clienteId) {
            if (!idValido(String(req.query.clienteId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de cliente no válido.'
                });
            }

            filtro.clienteId = convertirId(String(req.query.clienteId));
        }

        const lista = await ventas
            .find(filtro)
            .sort({ fecha: -1, fechaRegistro: -1 })
            .toArray();

        res.json(lista);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// VENTAS - CONSULTAR UNA VENTA
// ======================================================

app.get('/api/ventas/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const venta = await ventas.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        if (!venta) {
            return res.status(404).json({
                mensaje: 'No se encontró la venta.'
            });
        }

        res.json(venta);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// VENTAS - REGISTRAR Y DESCONTAR INVENTARIO
// ======================================================

app.post('/api/ventas', async (req, res) => {
    const productosDescontados = [];

    try {
        const datos = req.body || {};

        let items = Array.isArray(datos.items) ? datos.items : [];

        if (
            items.length === 0 &&
            (datos.productoId || datos.sku || datos.producto)
        ) {
            items = [{
                productoId: datos.productoId,
                sku: datos.sku,
                producto: datos.producto,
                cantidad: datos.cantidad,
                precioUnitario: datos.precioUnitario
            }];
        }

        const fecha = datos.fecha || fechaActual();

        if (items.length === 0 || !fechaValida(fecha)) {
            return res.status(400).json({
                mensaje: 'Agrega al menos un producto y una fecha válida.'
            });
        }

        const lineas = [];

        for (const item of items) {
            if (
                !Number.isInteger(item.cantidad) ||
                item.cantidad <= 0
            ) {
                throw Object.assign(
                    new Error('La cantidad debe ser un entero mayor que cero.'),
                    { status: 400 }
                );
            }

            let filtroProducto = {
                usuarioId: req.usuarioId,
                activo: { $ne: false }
            };

            if (item.productoId && idValido(String(item.productoId))) {
                filtroProducto._id = convertirId(String(item.productoId));
            } else if (texto(item.sku)) {
                filtroProducto.sku = texto(item.sku).toUpperCase();
            } else if (texto(item.producto)) {
                filtroProducto.nombre = texto(item.producto);
            } else {
                throw Object.assign(
                    new Error('Debes seleccionar un producto del inventario.'),
                    { status: 400 }
                );
            }

            const producto = await productos.findOne(filtroProducto);

            if (!producto) {
                throw Object.assign(
                    new Error('Uno de los productos no existe o está desactivado.'),
                    { status: 404 }
                );
            }

            const precio = item.precioUnitario === undefined
                ? producto.precio
                : item.precioUnitario;

            if (!numeroPositivo(precio)) {
                throw Object.assign(
                    new Error('El precio del producto no es válido.'),
                    { status: 400 }
                );
            }

            const descuento = await productos.updateOne(
                {
                    _id: producto._id,
                    usuarioId: req.usuarioId,
                    stock: { $gte: item.cantidad },
                    activo: { $ne: false }
                },
                {
                    $inc: {
                        stock: -item.cantidad
                    },
                    $set: {
                        fechaActualizacion: new Date()
                    }
                }
            );

            if (!descuento.modifiedCount) {
                throw Object.assign(
                    new Error(
                        `Stock insuficiente para ${producto.nombre}. Disponible: ${producto.stock}.`
                    ),
                    { status: 409 }
                );
            }

            productosDescontados.push({
                productoId: producto._id,
                cantidad: item.cantidad
            });

            lineas.push({
                productoId: producto._id,
                nombre: producto.nombre,
                sku: producto.sku,
                codigoBarras: producto.codigoBarras || null,
                cantidad: item.cantidad,
                precioUnitario: precio,
                subtotal: item.cantidad * precio
            });
        }

        let clienteId = null;
        let nombreCliente = texto(datos.cliente) || 'Venta de mostrador';

        if (datos.clienteId) {
            if (!idValido(String(datos.clienteId))) {
                throw Object.assign(
                    new Error('El identificador del cliente no es válido.'),
                    { status: 400 }
                );
            }

            const cliente = await clientes.findOne({
                _id: convertirId(String(datos.clienteId)),
                usuarioId: req.usuarioId
            });

            if (!cliente) {
                throw Object.assign(
                    new Error('El cliente seleccionado no existe.'),
                    { status: 404 }
                );
            }

            clienteId = cliente._id;
            nombreCliente = cliente.nombre;
        }

        const total = lineas.reduce(
            (suma, item) => suma + item.subtotal,
            0
        );

        const nuevaVenta = {
            usuarioId: req.usuarioId,
            clienteId,
            cliente: nombreCliente,
            items: lineas,
            producto: lineas.length === 1
                ? lineas[0].nombre
                : 'Venta con varios productos',
            cantidad: lineas.reduce(
                (suma, item) => suma + item.cantidad,
                0
            ),
            precioUnitario: lineas.length === 1
                ? lineas[0].precioUnitario
                : null,
            fecha,
            total,
            estado: 'registrada',
            fechaRegistro: new Date()
        };

        await ventas.insertOne(nuevaVenta);

        res.status(201).json({
            mensaje: 'Venta registrada correctamente y el inventario fue actualizado.',
            venta: nuevaVenta
        });

    } catch (error) {
        for (const item of productosDescontados) {
            await productos.updateOne(
                {
                    _id: item.productoId,
                    usuarioId: req.usuarioId
                },
                {
                    $inc: {
                        stock: item.cantidad
                    }
                }
            ).catch(console.error);
        }

        if (error.status) {
            return res.status(error.status).json({
                mensaje: error.message
            });
        }

        errorServidor(res, error, 'No fue posible registrar la venta.');
    }
});

// ======================================================
// VENTAS - ACTUALIZAR DATOS GENERALES
// ======================================================

app.put('/api/ventas/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const cambios = {};

        if (req.body.fecha !== undefined) {
            if (!fechaValida(req.body.fecha)) {
                return res.status(400).json({
                    mensaje: 'La fecha no es válida.'
                });
            }

            cambios.fecha = req.body.fecha;
        }

        if (req.body.cliente !== undefined) {
            cambios.cliente = texto(req.body.cliente);
        }

        if (req.body.estado !== undefined) {
            cambios.estado = texto(req.body.estado);
        }

        const resultado = await ventas.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            { $set: cambios }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'No se encontró la venta.'
            });
        }

        const ventaActualizada = await ventas.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Datos de la venta actualizados.',
            venta: ventaActualizada,
            nota: 'Para cambiar los productos o cantidades, anula la venta y registra una nueva.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// VENTAS - ELIMINAR Y DEVOLVER PRODUCTOS AL INVENTARIO
// ======================================================

app.delete('/api/ventas/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const venta = await ventas.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        if (!venta) {
            return res.status(404).json({
                mensaje: 'No se encontró la venta.'
            });
        }

        for (const item of venta.items || []) {
            await productos.updateOne(
                {
                    _id: item.productoId,
                    usuarioId: req.usuarioId
                },
                {
                    $inc: {
                        stock: item.cantidad
                    }
                }
            );
        }

        await ventas.deleteOne({
            _id: venta._id,
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Venta eliminada y cantidades devueltas al inventario.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// POSVENTA - CONSULTAR SOLICITUDES
// ======================================================

app.get('/api/posventa', async (req, res) => {
    try {
        const lista = await posventa
            .find({ usuarioId: req.usuarioId })
            .sort({ fechaRegistro: -1 })
            .toArray();

        res.json(lista);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// POSVENTA - CREAR SOLICITUD
// ======================================================

app.post('/api/posventa', async (req, res) => {
    try {
        const {
            cliente,
            clienteId,
            ventaId,
            tipo,
            descripcion
        } = req.body || {};

        if (!texto(tipo) || !texto(descripcion)) {
            return res.status(400).json({
                mensaje: 'Indica el tipo de solicitud y su descripción.'
            });
        }

        const caso = {
            usuarioId: req.usuarioId,
            cliente: texto(cliente) || 'Cliente no especificado',
            tipo: texto(tipo),
            descripcion: texto(descripcion),
            estado: 'recibida',
            fechaRegistro: new Date(),
            fechaActualizacion: new Date()
        };

        if (clienteId) {
            if (!idValido(String(clienteId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de cliente no válido.'
                });
            }

            caso.clienteId = convertirId(String(clienteId));
        }

        if (ventaId) {
            if (!idValido(String(ventaId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de venta no válido.'
                });
            }

            caso.ventaId = convertirId(String(ventaId));
        }

        await posventa.insertOne(caso);

        res.status(201).json({
            mensaje: 'Solicitud de posventa registrada.',
            caso
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// POSVENTA - ACTUALIZAR SOLICITUD
// ======================================================

app.put('/api/posventa/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const cambios = {
            fechaActualizacion: new Date()
        };

        if (req.body.estado !== undefined) {
            cambios.estado = texto(req.body.estado);
        }

        if (req.body.descripcion !== undefined) {
            cambios.descripcion = texto(req.body.descripcion);
        }

        if (req.body.observaciones !== undefined) {
            cambios.observaciones = texto(req.body.observaciones);
        }

        const resultado = await posventa.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            { $set: cambios }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'Solicitud no encontrada.'
            });
        }

        const caso = await posventa.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Solicitud actualizada.',
            caso
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// POSVENTA - ELIMINAR SOLICITUD
// ======================================================

app.delete('/api/posventa/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const resultado = await posventa.deleteOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        if (!resultado.deletedCount) {
            return res.status(404).json({
                mensaje: 'Solicitud no encontrada.'
            });
        }

        res.json({
            mensaje: 'Solicitud eliminada correctamente.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// GARANTÍAS - CONSULTAR
// ======================================================

app.get('/api/garantias', async (req, res) => {
    try {
        const lista = await garantias
            .find({ usuarioId: req.usuarioId })
            .sort({ fechaRegistro: -1 })
            .toArray();

        res.json(lista);

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// GARANTÍAS - REGISTRAR
// ======================================================

app.post('/api/garantias', async (req, res) => {
    try {
        const {
            cliente,
            clienteId,
            producto,
            productoId,
            ventaId,
            fechaInicio,
            fechaFin,
            descripcion
        } = req.body || {};

        if (
            !texto(producto) ||
            !fechaValida(fechaInicio) ||
            !fechaValida(fechaFin) ||
            fechaFin < fechaInicio
        ) {
            return res.status(400).json({
                mensaje: 'Indica el producto y un rango de fechas válido para la garantía.'
            });
        }

        const garantia = {
            usuarioId: req.usuarioId,
            cliente: texto(cliente) || 'Cliente no especificado',
            producto: texto(producto),
            fechaInicio,
            fechaFin,
            descripcion: texto(descripcion),
            estado: 'vigente',
            fechaRegistro: new Date()
        };

        if (clienteId) {
            if (!idValido(String(clienteId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de cliente no válido.'
                });
            }

            garantia.clienteId = convertirId(String(clienteId));
        }

        if (productoId) {
            if (!idValido(String(productoId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de producto no válido.'
                });
            }

            garantia.productoId = convertirId(String(productoId));
        }

        if (ventaId) {
            if (!idValido(String(ventaId))) {
                return res.status(400).json({
                    mensaje: 'Identificador de venta no válido.'
                });
            }

            garantia.ventaId = convertirId(String(ventaId));
        }

        await garantias.insertOne(garantia);

        res.status(201).json({
            mensaje: 'Garantía registrada correctamente.',
            garantia
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// GARANTÍAS - ACTUALIZAR
// ======================================================

app.put('/api/garantias/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const cambios = {};

        if (req.body.estado !== undefined) {
            cambios.estado = texto(req.body.estado);
        }

        if (req.body.descripcion !== undefined) {
            cambios.descripcion = texto(req.body.descripcion);
        }

        if (req.body.fechaFin !== undefined) {
            if (!fechaValida(req.body.fechaFin)) {
                return res.status(400).json({
                    mensaje: 'La fecha final no es válida.'
                });
            }

            cambios.fechaFin = req.body.fechaFin;
        }

        const resultado = await garantias.updateOne(
            {
                _id: convertirId(req.params.id),
                usuarioId: req.usuarioId
            },
            { $set: cambios }
        );

        if (!resultado.matchedCount) {
            return res.status(404).json({
                mensaje: 'Garantía no encontrada.'
            });
        }

        const garantia = await garantias.findOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        res.json({
            mensaje: 'Garantía actualizada.',
            garantia
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// GARANTÍAS - ELIMINAR
// ======================================================

app.delete('/api/garantias/:id', async (req, res) => {
    try {
        if (!idValido(req.params.id)) {
            return res.status(400).json({
                mensaje: 'Identificador no válido.'
            });
        }

        const resultado = await garantias.deleteOne({
            _id: convertirId(req.params.id),
            usuarioId: req.usuarioId
        });

        if (!resultado.deletedCount) {
            return res.status(404).json({
                mensaje: 'Garantía no encontrada.'
            });
        }

        res.json({
            mensaje: 'Garantía eliminada correctamente.'
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// CONFIGURACIÓN DEL NEGOCIO - CONSULTAR
// ======================================================

app.get('/api/configuracion', async (req, res) => {
    try {
        const datos = await configuracion.findOne({
            usuarioId: req.usuarioId
        });

        res.json(datos || {
            nombreNegocio: '',
            telefono: '',
            correo: '',
            direccion: ''
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// CONFIGURACIÓN DEL NEGOCIO - GUARDAR
// ======================================================

app.put('/api/configuracion', async (req, res) => {
    try {
        const {
            nombreNegocio,
            telefono,
            correo,
            direccion
        } = req.body || {};

        if (texto(correo) && !correoValido(correo)) {
            return res.status(400).json({
                mensaje: 'El correo de contacto no es válido.'
            });
        }

        const datos = {
            usuarioId: req.usuarioId,
            nombreNegocio: texto(nombreNegocio),
            telefono: texto(telefono),
            correo: texto(correo).toLowerCase(),
            direccion: texto(direccion),
            fechaActualizacion: new Date()
        };

        await configuracion.updateOne(
            { usuarioId: req.usuarioId },
            { $set: datos },
            { upsert: true }
        );

        res.json({
            mensaje: 'Configuración guardada correctamente.',
            configuracion: datos
        });

    } catch (error) {
        errorServidor(res, error);
    }
});

// ======================================================
// MANEJO DE RUTAS NO ENCONTRADAS
// ======================================================

app.use('/api', (req, res) => {
    res.status(404).json({
        mensaje: 'La ruta solicitada no existe.'
    });
});

// ======================================================
// CONECTAR MONGODB E INICIAR SERVIDOR
// ======================================================

async function crearColeccionSiNoExiste(nombre) {
    try {
        await db.createCollection(nombre);
    } catch (error) {
        if (error.code !== 48) {
            throw error;
        }
    }
}

async function crearIndiceSeguro(coleccion, claves, opciones) {
    const indices = await coleccion.listIndexes().toArray();

    const indiceExistente = indices.find(indice =>
        JSON.stringify(indice.key) === JSON.stringify(claves)
    );

    if (indiceExistente) {
        if (indiceExistente.unique === true) {
            console.log(`Índice existente conservado: ${indiceExistente.name}`);
            return;
        }

        throw new Error(
            `El índice ${indiceExistente.name} ya existe, pero no es único. ` +
            'No se modificó automáticamente para proteger los datos existentes.'
        );
    }

    await coleccion.createIndex(claves, opciones);
    console.log(`Índice creado: ${Object.keys(claves).join('_')}`);
}

async function iniciarServidor() {
    try {
        await mongoClient.connect();

        db = mongoClient.db(
            process.env.MONGODB_DB || 'plataforma_ventas'
        );

        const nombresColecciones = [
            'usuarios',
            'productos',
            'clientes',
            'ventas',
            'posventa',
            'garantias',
            'configuracion'
        ];

        for (const nombre of nombresColecciones) {
            await crearColeccionSiNoExiste(nombre);
        }

        usuarios = db.collection('usuarios');
        productos = db.collection('productos');
        clientes = db.collection('clientes');
        ventas = db.collection('ventas');
        posventa = db.collection('posventa');
        garantias = db.collection('garantias');
        configuracion = db.collection('configuracion');

        await crearIndiceSeguro(
            usuarios,
            { correo: 1 },
            { unique: true }
        );

        await crearIndiceSeguro(
            productos,
            { usuarioId: 1, sku: 1 },
            { unique: true }
        );

        await crearIndiceSeguro(
            productos,
            { usuarioId: 1, codigoBarras: 1 },
            {
                unique: true,
                partialFilterExpression: {
                    codigoBarras: { $type: 'string' }
                }
            }
        );

        await crearIndiceSeguro(
            clientes,
            { usuarioId: 1, documento: 1 },
            {
                unique: true,
                partialFilterExpression: {
                    documento: { $type: 'string' }
                }
            }
        );

        console.log('--------------------------------------');
        console.log('MongoDB conectado correctamente.');
        console.log(`Base de datos: ${process.env.MONGODB_DB || 'plataforma_ventas'}`);
        console.log('Colecciones listas:');

        for (const nombre of nombresColecciones) {
            console.log(`- ${nombre}`);
        }

        console.log('No se agregaron datos de ejemplo.');
        console.log('--------------------------------------');

        // ==================================================
        // VERIFICAR CONFIGURACIÓN DE BREVO
        // ==================================================

        if (!brevoApiKey) {
            console.error('BREVO: falta la variable BREVO_API_KEY en Render.');
        } else if (!correoValido(brevoRemitente)) {
            console.error(
                'BREVO: falta un correo remitente válido. ' +
                'Configura BREVO_SENDER_EMAIL o SMTP_FROM en Render.'
            );
        } else {
            console.log('BREVO: clave API y correo remitente configurados.');
            console.log(`BREVO: remitente ${brevoNombreRemitente} <${brevoRemitente}>.`);
            console.log('BREVO: los correos se enviarán mediante HTTPS.');
        }

        // ==================================================
        // INICIAR SERVIDOR
        // ==================================================

        const servidor = app.listen(PORT, () => {
            console.log(`Servidor corriendo en http://localhost:${PORT}`);
            console.log('Plataforma DUVER REGISTRO lista para recibir solicitudes.');
        });

        servidor.on('error', error => {
            if (error.code === 'EADDRINUSE') {
                console.error(
                    `El puerto ${PORT} ya está ocupado. No se inició otra instancia del servidor.`
                );
            } else {
                console.error('Error del servidor:', error);
            }

            process.exitCode = 1;
        });

    } catch (error) {
        console.error('No fue posible iniciar el servidor:', error);
        process.exitCode = 1;
        await mongoClient.close().catch(() => {});
    }
}

iniciarServidor();
