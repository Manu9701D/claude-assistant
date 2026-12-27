@echo off
rem Ordenes para la app abierta (cli.mjs); lo demas, los presets en la terminal (ca.ps1)
for %%c in (ayuda pestanas leer enviar buscar uso tareas programar receta herramientas pdf) do if /i "%~1"=="%%c" goto cli
powershell -NoLogo -ExecutionPolicy Bypass -File "%~dp0ca.ps1" %*
exit /b %errorlevel%
:cli
node "%~dp0cli.mjs" %*
