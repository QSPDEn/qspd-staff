FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
RUN QSPD_DEBUG=0 QSPD_SECRET_KEY=build-only python manage.py collectstatic --noinput
EXPOSE 8000
# Migrations run on start so a new release never serves against an old schema.
CMD ["sh", "-c", "python manage.py migrate --noinput && python manage.py bootstrap_admin && gunicorn config.wsgi:application --bind 0.0.0.0:${PORT:-8000} --workers 2"]
