from django.urls import path

from . import views

app_name = "leave"
urlpatterns = [
    path("", views.request_list, name="list"),
    path("new/", views.request_create, name="create"),
    path("types/", views.type_list, name="types"),
    path("<int:pk>/", views.request_detail, name="detail"),
    path("<int:pk>/decide/", views.request_decide, name="decide"),
    path("<int:pk>/cancel/", views.request_cancel, name="cancel"),
    path("employee/<int:employee_id>/", views.employee_balance, name="balance"),
]
